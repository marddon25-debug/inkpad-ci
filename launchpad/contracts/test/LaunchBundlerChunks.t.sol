// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import "forge-std/console2.sol";

import {Launchpad} from "../src/Launchpad.sol";
import {LaunchBundler} from "../src/LaunchBundler.sol";
import {LaunchRouter} from "../src/LaunchRouter.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {WETH9} from "../src/WETH9.sol";
import {IUniswapV3Factory} from "../src/interfaces/IUniswapV3.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @title LaunchBundlerChunks
/// @notice The 200-wallet bundle follow-ups of 2026-10-15: `bundleBuyCurveMin` (curve chunk with a
/// required per-leg floor, no leg skipping, the chunk counted as ONE buy for the pad's max-buy
/// rule via the reverted `probeBuy` sub-call) and `bundleBuyV3LPMin` (native V3LP chunk with
/// per-leg floors). Local: v3-core factory + WETH9 + a fresh pad at the shipping 0.1% trade fee.
contract LaunchBundlerChunksTest is Test {
    uint256 constant DL = type(uint256).max;
    IUniswapV3Factory factory;
    WETH9 weth;
    Launchpad pad;
    LaunchBundler bundler;
    address feeRecipient = address(0xFEE);
    address creator = address(0xC0FFEE);
    address payer = address(0xBA7E5);

    function setUp() public {
        factory = IUniswapV3Factory(deployCode("UniswapV3Factory.sol:UniswapV3Factory"));
        weth = new WETH9();
        pad = new Launchpad(address(factory), address(weth), feeRecipient, 10, 0, 5000, address(new VaultFactory()), 0.4 ether);
        LaunchRouter router = new LaunchRouter(address(factory), address(weth), pad.FEE_TIER(), address(pad));
        pad.setRouter(address(router));
        bundler = new LaunchBundler(address(pad));
        vm.deal(payer, 1000 ether);
        vm.deal(creator, 1000 ether);
    }

    // ───────────────────────────── helpers ─────────────────────────────

    function _launch(Launchpad.Mode mode, uint16 taxBps, uint16 launchTaxBps, uint32 launchTaxDuration)
        internal
        returns (address token)
    {
        vm.prank(creator);
        token = pad.launch(
            Launchpad.LaunchParams(
                "Chunk", "CHK", "u", mode, Launchpad.Category.MEME, taxBps, Launchpad.LpMode.LOCK,
                launchTaxBps, launchTaxDuration, address(0), 0, 0, 0, address(0)
            )
        );
    }

    function _curve(uint16 taxBps) internal returns (address) {
        return _launch(Launchpad.Mode.CURVE, taxBps, 0, 0);
    }

    function _legs(uint256 n, uint256 each, uint256 salt) internal pure returns (address[] memory r, uint256[] memory m) {
        r = new address[](n);
        m = new uint256[](n);
        for (uint256 i; i < n; i++) {
            r[i] = address(uint160(uint256(keccak256(abi.encode(salt, i)))));
            m[i] = each;
        }
    }

    function _ones(uint256 n) internal pure returns (uint256[] memory o) {
        o = new uint256[](n);
        for (uint256 i; i < n; i++) o[i] = 1;
    }

    /// What each recipient WOULD receive from this chunk on the live state - the role the
    /// client's re-quote plays - read by running it with floors of 1 and rolling back.
    function _quote(address token, address[] memory r, uint256[] memory m) internal returns (uint256[] memory q) {
        uint256 s = vm.snapshotState();
        uint256 total;
        for (uint256 i; i < m.length; i++) total += m[i];
        vm.prank(payer);
        bundler.bundleBuyCurveMin{value: total}(token, r, m, _ones(r.length), 0, DL);
        q = new uint256[](r.length);
        for (uint256 i; i < r.length; i++) q[i] = IERC20(token).balanceOf(r[i]);
        vm.revertToState(s);
    }

    function _sum(uint256[] memory m) internal pure returns (uint256 t) {
        for (uint256 i; i < m.length; i++) t += m[i];
    }

    function _assertEmpty(address token) internal view {
        assertEq(IERC20(token).balanceOf(address(bundler)), 0, "bundler kept tokens");
        assertEq(weth.balanceOf(address(bundler)), 0, "bundler kept base");
        assertEq(address(bundler).balance, 0, "bundler kept native");
        assertEq(weth.allowance(address(bundler), address(pad)), 0, "standing allowance");
    }

    // ───────────────────────────── floors ─────────────────────────────

    /// Every recipient receives EXACTLY its quote, the quotes are accepted as floors, the fee is
    /// feeBps of the spent base, and an overpayment comes back in native.
    function test_min_chunk_delivers_exact_quotes_fee_and_refund() public {
        address token = _curve(100); // 1% creator tax: net < gross
        (address[] memory r, uint256[] memory m) = _legs(12, 0.05 ether, 1);
        uint256[] memory q = _quote(token, r, m);
        uint256 total = _sum(m);
        uint16 feeBps = 100; // the app-fee cap is 1% (owner decision 2026-10-17)
        uint256 maxFee = (total * feeBps) / 10000;
        uint256 extra = 0.3 ether;
        uint256 b0 = payer.balance;
        uint256 fr0 = weth.balanceOf(feeRecipient);
        vm.prank(payer);
        bundler.bundleBuyCurveMin{value: total + maxFee + extra}(token, r, m, q, feeBps, DL);
        for (uint256 i; i < r.length; i++) assertEq(IERC20(token).balanceOf(r[i]), q[i], "exact quote");
        assertEq(b0 - payer.balance, total + maxFee, "paid exactly the buys + the fee");
        assertGe(weth.balanceOf(feeRecipient) - fr0, maxFee, "fee arrived (plus the pad's trade fee)");
        _assertEmpty(token);
    }

    /// A floor one wei above the quote reverts the whole chunk (nothing is delivered).
    function test_min_chunk_floor_above_quote_reverts() public {
        address token = _curve(100);
        (address[] memory r, uint256[] memory m) = _legs(5, 0.05 ether, 2);
        uint256[] memory q = _quote(token, r, m);
        q[3] += 1;
        vm.prank(payer);
        vm.expectRevert(Launchpad.Slippage.selector);
        bundler.bundleBuyCurveMin{value: _sum(m)}(token, r, m, q, 0, DL);
    }

    /// A floor that moved because someone bought first (the reason chunks are re-quoted).
    function test_min_chunk_reverts_after_a_frontrun() public {
        address token = _curve(0);
        (address[] memory r, uint256[] memory m) = _legs(5, 0.05 ether, 3);
        uint256[] memory q = _quote(token, r, m);
        address other = address(0x0711E2);
        vm.deal(other, 1 ether);
        vm.startPrank(other);
        weth.deposit{value: 0.5 ether}();
        weth.approve(address(pad), 0.5 ether);
        pad.buy(token, 0.5 ether, 0, DL);
        vm.stopPrank();
        vm.prank(payer);
        vm.expectRevert(Launchpad.Slippage.selector);
        bundler.bundleBuyCurveMin{value: _sum(m)}(token, r, m, q, 0, DL);
    }

    function test_min_chunk_requires_floors_and_lengths() public {
        address token = _curve(0);
        (address[] memory r, uint256[] memory m) = _legs(3, 0.01 ether, 4);
        uint256[] memory q = _ones(3);
        q[1] = 0;
        vm.prank(payer);
        vm.expectRevert(bytes("floor0"));
        bundler.bundleBuyCurveMin{value: 0.03 ether}(token, r, m, q, 0, DL);
        vm.prank(payer);
        vm.expectRevert(bytes("len"));
        bundler.bundleBuyCurveMin{value: 0.03 ether}(token, r, m, _ones(2), 0, DL);
        vm.prank(payer);
        vm.expectRevert(bytes("underpaid"));
        bundler.bundleBuyCurveMin{value: 0.03 ether}(token, r, m, _ones(3), 100, DL);
    }

    /// No leg skipping: a chunk whose middle leg graduates the curve reverts as a whole.
    function test_min_chunk_does_not_skip_after_graduation() public {
        address token = _curve(0);
        address[] memory r = new address[](3);
        uint256[] memory m = new uint256[](3);
        r[0] = address(0xA1); m[0] = 1 ether;
        r[1] = address(0xA2); m[1] = 9 ether; // fills the 8-ether default curve
        r[2] = address(0xA3); m[2] = 1 ether;
        vm.prank(payer);
        vm.expectRevert(Launchpad.NotCurve.selector);
        bundler.bundleBuyCurveMin{value: 11 ether}(token, r, m, _ones(3), 0, DL);
    }

    /// The LAST leg may graduate the curve: its clamp change comes back in native and the fee is
    /// charged on what was spent.
    function test_min_chunk_last_leg_graduates_and_refunds() public {
        address token = _curve(100);
        address[] memory r = new address[](3);
        uint256[] memory m = new uint256[](3);
        r[0] = address(0xB1); m[0] = 3 ether;
        r[1] = address(0xB2); m[1] = 3 ether;
        r[2] = address(0xB3); m[2] = 4 ether; // only ~2 ether of it fits
        uint256[] memory q = _quote(token, r, m);
        uint16 feeBps = 100;
        uint256 maxFee = (10 ether * uint256(feeBps)) / 10000;
        uint256 b0 = payer.balance;
        vm.prank(payer);
        bundler.bundleBuyCurveMin{value: 10 ether + maxFee}(token, r, m, q, feeBps, DL);
        assertTrue(pad.getLaunch(token).graduated, "graduated on the last leg");
        for (uint256 i; i < 3; i++) assertEq(IERC20(token).balanceOf(r[i]), q[i]);
        uint256 paid = b0 - payer.balance;
        assertLt(paid, 9 ether, "the clamp change came back");
        _assertEmpty(token);
    }

    // ───────────────────────────── max-buy (one buy per chunk) ─────────────────────────────

    /// cap = 1% of supply = 10M tokens for an hour. ~0.005 ether buys ~2.5M tokens early on.
    function _armed(uint16 taxBps, uint16 launchTaxBps, uint32 dur, uint32 window, uint16 bps) internal returns (address token) {
        token = _launch(Launchpad.Mode.CURVE, taxBps, launchTaxBps, dur);
        vm.prank(creator);
        pad.armMaxBuy(token, window, bps);
    }

    function test_maxbuy_chunk_within_cap_passes() public {
        address token = _armed(0, 0, 0, 1 hours, 100);
        (address[] memory r, uint256[] memory m) = _legs(3, 0.005 ether, 10); // ~7.5M < 10M
        vm.prank(payer);
        bundler.bundleBuyCurveMin{value: 0.015 ether}(token, r, m, _ones(3), 0, DL);
        assertGt(IERC20(token).balanceOf(r[2]), 0);
        _assertEmpty(token);
    }

    /// Each leg is under the per-call cap, the chunk is not: refused as ONE buy.
    function test_maxbuy_chunk_spread_over_legs_reverts() public {
        address token = _armed(0, 0, 0, 1 hours, 100);
        (address[] memory r, uint256[] memory m) = _legs(40, 0.001 ether, 11); // ~20M total, 0.5M each
        vm.prank(payer);
        vm.expectRevert(bytes("maxbuy-tx"));
        bundler.bundleBuyCurveMin{value: 0.04 ether}(token, r, m, _ones(40), 0, DL);
        // the same legs one per transaction would each pass the pad: the rule is about ONE tx
        address[] memory r1 = new address[](1);
        uint256[] memory m1 = new uint256[](1);
        r1[0] = r[0]; m1[0] = m[0];
        vm.prank(payer);
        bundler.bundleBuyCurveMin{value: 0.001 ether}(token, r1, m1, _ones(1), 0, DL);
    }

    /// Net vs gross: under a 30% launch tax the legs' NET sum is under the cap while the GROSS
    /// (what the pad meters) is over it - refused. The same chunk with gross under passes.
    function test_maxbuy_is_metered_gross_under_launch_tax() public {
        // The anti-snipe premium is QUOTE-side now, so the only token-side cut on a curve buy is the
        // base creator tax. The pad's per-tx max-buy (which the bundler probes as ONE buy) must still
        // meter the GROSS the chunk pulls off the curve, not the smaller net the recipients keep.
        // A utility 6% base tax widens the gross/net gap so the cap can sit strictly between them.
        uint16 baseTax = 600;
        vm.prank(creator);
        address token = pad.launch(
            Launchpad.LaunchParams(
                "Chunk", "CHK", "u", Launchpad.Mode.CURVE, Launchpad.Category.UTILITY, baseTax,
                Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 0, 0, address(0)
            )
        );
        (address[] memory r, uint256[] memory m) = _legs(4, 0.006 ether, 12);

        // Probe the aggregate this 4-leg chunk pulls off the curve, with NO cap armed (rolled back).
        uint256[] memory q = _quote(token, r, m); // net each recipient keeps
        uint256 netTotal;
        for (uint256 i; i < q.length; i++) netTotal += q[i];
        uint256 grossTotal = (netTotal * 10000) / (10000 - baseTax); // what left the curve, pre base tax

        // Arm the cap strictly BETWEEN the net and the gross: metering the net lets the chunk through,
        // metering the gross refuses it.
        uint16 capBps = uint16((((netTotal + grossTotal) / 2) * 10000) / pad.TOTAL_SUPPLY());
        uint256 armed = (pad.TOTAL_SUPPLY() * capBps) / 10000;
        assertLt(netTotal, armed, "the net the chunk delivers is under the cap");
        assertGt(grossTotal, armed, "but the gross it pulls off the curve is over it");
        vm.prank(creator);
        pad.armMaxBuy(token, 1 hours, capBps);

        uint256 s = vm.snapshotState();
        // a stranger's single plain buy of the same total is refused by the pad itself (gross over cap)
        vm.deal(address(0xDEAD5), 1 ether);
        vm.startPrank(address(0xDEAD5));
        weth.deposit{value: 0.024 ether}();
        weth.approve(address(pad), 0.024 ether);
        vm.expectRevert(Launchpad.MaxBuy.selector);
        pad.buy(token, 0.024 ether, 0, DL);
        vm.stopPrank();
        vm.revertToState(s);

        // and the chunk is refused too - the bundler probes it as ONE buy, metered on the GROSS
        vm.prank(payer);
        vm.expectRevert(bytes("maxbuy-tx"));
        bundler.bundleBuyCurveMin{value: 0.024 ether}(token, r, m, _ones(4), 0, DL);

        // a smaller 3-leg chunk, whose gross is under the cap, goes through
        (r, m) = _legs(3, 0.006 ether, 13);
        vm.prank(payer);
        bundler.bundleBuyCurveMin{value: 0.018 ether}(token, r, m, _ones(3), 0, DL);
        uint256 net3 = IERC20(token).balanceOf(r[0]) + IERC20(token).balanceOf(r[1]) + IERC20(token).balanceOf(r[2]);
        assertLt(net3, armed, "the smaller chunk delivered under the cap");
        _assertEmpty(token);
    }

    /// The window closes; the probe is skipped from launchTime + 1 day on (the pad's maximum).
    function test_maxbuy_window_expiry() public {
        address token = _armed(0, 0, 0, 1 days, 100);
        (address[] memory r, uint256[] memory m) = _legs(40, 0.001 ether, 14);
        uint256 t0 = block.timestamp;
        vm.warp(t0 + 1 days - 1);
        vm.prank(payer);
        vm.expectRevert(bytes("maxbuy-tx"));
        bundler.bundleBuyCurveMin{value: 0.04 ether}(token, r, m, _ones(40), 0, DL);
        vm.warp(t0 + 1 days);
        vm.prank(payer);
        bundler.bundleBuyCurveMin{value: 0.04 ether}(token, r, m, _ones(40), 0, DL);
        _assertEmpty(token);
    }

    /// A short window: after it, the probe still runs (first day) but the pad no longer refuses.
    function test_maxbuy_short_window_closed_passes() public {
        address token = _armed(0, 0, 0, 10 minutes, 100);
        (address[] memory r, uint256[] memory m) = _legs(40, 0.001 ether, 15);
        vm.warp(block.timestamp + 10 minutes);
        vm.prank(payer);
        bundler.bundleBuyCurveMin{value: 0.04 ether}(token, r, m, _ones(40), 0, DL);
        _assertEmpty(token);
    }

    /// Near graduation the probe is clamped under the target: a chunk whose last leg graduates
    /// under a cap ABOVE the curve's whole supply (81%) passes; the probe did not graduate
    /// anything itself (one graduation's gas, not two).
    function test_maxbuy_near_graduation_not_falsely_blocked() public {
        address token = _armed(0, 0, 0, 1 hours, 8100);
        address[] memory r = new address[](3);
        uint256[] memory m = new uint256[](3);
        r[0] = address(0xC1); m[0] = 3 ether;
        r[1] = address(0xC2); m[1] = 3 ether;
        r[2] = address(0xC3); m[2] = 4 ether;
        uint256[] memory q = _quote(token, r, m);
        uint256 g0 = gasleft();
        vm.prank(payer);
        bundler.bundleBuyCurveMin{value: 10 ether}(token, r, m, q, 0, DL);
        uint256 used = g0 - gasleft();
        assertTrue(pad.getLaunch(token).graduated);
        for (uint256 i; i < 3; i++) assertEq(IERC20(token).balanceOf(r[i]), q[i]);
        console2.log("graduating 3-leg chunk under an open window, gas", used);
        _assertEmpty(token);
    }

    /// ...and the same chunk under a 50% cap takes ~80% of supply in one tx: refused.
    function test_maxbuy_near_graduation_over_cap_reverts() public {
        address token = _armed(0, 0, 0, 1 hours, 5000);
        address[] memory r = new address[](3);
        uint256[] memory m = new uint256[](3);
        r[0] = address(0xD1); m[0] = 3 ether;
        r[1] = address(0xD2); m[1] = 3 ether;
        r[2] = address(0xD3); m[2] = 4 ether;
        vm.prank(payer);
        vm.expectRevert(bytes("maxbuy-tx"));
        bundler.bundleBuyCurveMin{value: 10 ether}(token, r, m, _ones(3), 0, DL);
    }

    function test_probe_is_self_only() public {
        address token = _curve(0);
        vm.expectRevert(bytes("self"));
        bundler.probeBuy(token, 1 ether, DL);
    }

    /// Errors other than MaxBuy bubble out of the probe unchanged (here: an expired deadline).
    function test_probe_bubbles_other_errors() public {
        address token = _armed(0, 0, 0, 1 hours, 100);
        (address[] memory r, uint256[] memory m) = _legs(2, 0.001 ether, 16);
        vm.warp(block.timestamp + 100);
        vm.prank(payer);
        vm.expectRevert(Launchpad.Expired.selector);
        bundler.bundleBuyCurveMin{value: 0.002 ether}(token, r, m, _ones(2), 0, block.timestamp - 1);
    }

    // ───────────────────────────── gas ─────────────────────────────

    /// 200 FRESH recipients in one chunk (cold SSTOREs), with and without the first-day probe.
    function test_gas_200_recipient_chunk() public {
        address token = _curve(100);
        (address[] memory r, uint256[] memory m) = _legs(200, 0.001 ether, 17);
        uint256[] memory q = _quote(token, r, m);
        uint256 g0 = gasleft();
        vm.prank(payer);
        bundler.bundleBuyCurveMin{value: 0.2 ether + 0.002 ether}(token, r, m, q, 100, DL);
        uint256 used = g0 - gasleft();
        console2.log("200-leg bundleBuyCurveMin (taxed, probe on), gas", used);
        console2.log("  per leg", used / 200);
        for (uint256 i; i < 200; i++) assertEq(IERC20(token).balanceOf(r[i]), q[i]);
        _assertEmpty(token);

        address token2 = _curve(0);
        (r, m) = _legs(200, 0.001 ether, 18);
        vm.warp(block.timestamp + 1 days);
        g0 = gasleft();
        vm.prank(payer);
        bundler.bundleBuyCurveMin{value: 0.2 ether}(token2, r, m, _ones(200), 0, DL);
        used = g0 - gasleft();
        console2.log("200-leg bundleBuyCurveMin (untaxed, probe off), gas", used);
    }

    // ───────────────────────────── V3LP ─────────────────────────────

    function test_v3lp_min_floors() public {
        address token = _launch(Launchpad.Mode.V3LP, 0, 0, 0);
        (address[] memory r, uint256[] memory m) = _legs(5, 0.01 ether, 20);
        uint256 total = _sum(m);
        // quote by running and rolling back
        uint256 s = vm.snapshotState();
        vm.prank(payer);
        bundler.bundleBuyV3LPMin{value: total}(token, r, m, _ones(5), 0, DL);
        uint256[] memory q = new uint256[](5);
        for (uint256 i; i < 5; i++) q[i] = IERC20(token).balanceOf(r[i]);
        vm.revertToState(s);

        uint256[] memory hi = new uint256[](5);
        for (uint256 i; i < 5; i++) hi[i] = q[i];
        hi[4] += 1;
        vm.prank(payer);
        vm.expectRevert();
        bundler.bundleBuyV3LPMin{value: total}(token, r, m, hi, 0, DL);

        uint256[] memory z = _ones(5);
        z[0] = 0;
        vm.prank(payer);
        vm.expectRevert(bytes("floor0"));
        bundler.bundleBuyV3LPMin{value: total}(token, r, m, z, 0, DL);

        uint256 fr0 = weth.balanceOf(feeRecipient);
        uint256 b0 = payer.balance;
        vm.prank(payer);
        bundler.bundleBuyV3LPMin{value: total + (total * 100) / 10000 + 1 ether}(token, r, m, q, 100, DL);
        for (uint256 i; i < 5; i++) assertEq(IERC20(token).balanceOf(r[i]), q[i], "exact quote");
        assertEq(b0 - payer.balance, total + (total * 100) / 10000, "overpayment refunded");
        assertGe(weth.balanceOf(feeRecipient) - fr0, (total * 100) / 10000);
        assertEq(IERC20(token).balanceOf(address(bundler)), 0);
        assertEq(weth.balanceOf(address(bundler)), 0);
    }

    receive() external payable {}
}
