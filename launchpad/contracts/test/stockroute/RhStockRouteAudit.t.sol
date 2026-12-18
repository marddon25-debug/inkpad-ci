// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {StockRouteBase} from "./StockRouteBase.sol";
import {RhStockRoute} from "../../src/stockroute/RhStockRoute.sol";
import {SStockGuardIsm} from "../../src/stockroute/SStockGuardIsm.sol";
import {RhBoxBase} from "../../src/stockroute/RhBoxBase.sol";
import {RhBuyBox} from "../../src/stockroute/RhBuyBox.sol";
import {RhSellBox} from "../../src/stockroute/RhSellBox.sol";
import {KyberCheck} from "../../src/stockroute/lib/KyberCheck.sol";
import {BuyOrder, SellOrder, KIND_BUY, ACTION_PAY_TO_EVM} from "../../src/stockroute/lib/Types.sol";
import {MockDepository} from "./StockRouteMocks.sol";

interface IRouterHandle {
    function handle(uint32 origin, bytes32 sender, bytes calldata body) external payable;
}

/// A refund caller whose ETH-refund hook tries to re-enter the route to collect a second fee.
contract ReenteringCaller {
    RhStockRoute immutable route;
    BuyOrder internal order;
    address internal token;
    bool public reentryBlocked;

    constructor(RhStockRoute r) {
        route = r;
    }

    function go(BuyOrder calldata o, address t) external payable {
        order = o;
        token = t;
        route.refundBuy{value: msg.value}(o);
    }

    receive() external payable {
        try route.refundBuy(order) {} catch {
            reentryBlocked = true;
        }
        try route.sweepBuy(order, token) {} catch {}
    }
}

/// Repro-style self-audit (design §12 T-A): each test tries to break one invariant with a concrete attack. A test named
/// `B*` reproduces a finding that was FIXED (it failed before the fix); `L*` pins a known limitation that cannot be fixed
/// in these contracts (it documents the behaviour and must keep passing so the limitation stays exactly as described).
contract RhStockRouteAuditTest is StockRouteBase {
    function _seed(uint256 amount) internal {
        nvda.mint(nvdaRouter, amount); // stands for earlier buys locked in the router
    }

    // ───────────────────────────── B1: dust donation griefing (fixed) ─────────────────────────────

    /// Before the fix the box swapped its whole live balance, and the Kyber check pins desc.amount to it: anyone could
    /// front-run every keeper buy with 1 wei of USDG (code 5) until the deadline, forcing a refund. Now the keeper commits
    /// amountIn and any extra is swept to the user.
    function test_B1_buy_dust_donation_cannot_invalidate_the_keeper_route() public {
        BuyOrder memory o = _buyOrder(49_750_000);
        address box = route.buyBoxOf(o);
        _fund(box, 50e6);
        uint256 amountIn = _amountIn(o, 50e6);
        bytes memory r = _kyberRoute(address(usdg), address(nvda), amountIn, box); // built before the donation
        vm.prank(stranger);
        usdg.mint(box, 1); // the griefer's front-run
        vm.prank(keeperA);
        route.openAndBuy{value: FEE}(o, KYBER_ID, amountIn, r);
        assertEq(RhBuyBox(payable(box)).state(), 1);
        assertEq(usdg.balanceOf(box), 1, "the donation stays in the box");
        // since audit M-2 nobody is made to bridge dust: a USDG sweep needs more than the keeper fee
        vm.prank(keeperA);
        vm.expectRevert(RhBoxBase.Nothing.selector);
        route.sweepBuy{value: FEE}(o, address(usdg));
        // with a real late delivery on top it goes home, the donation included
        _fund(box, 5e6);
        vm.prank(keeperA);
        route.sweepBuy{value: FEE}(o, address(usdg));
        (address from, bytes32 to, uint256 amount) = _lastWarp();
        assertEq(from, usdgRouter);
        assertEq(to, USER);
        assertEq(amount, 5e6 + 1 - o.keeperFee);
    }

    function test_B1_sell_dust_donation_cannot_invalidate_the_keeper_route() public {
        _seed(10e18);
        SellOrder memory o = _sellOrder(1e18, 99e6, 98e6);
        address box = route.sellBoxOf(o);
        _release(SN_NVDA, nvdaRouter, box, 1e18);
        bytes memory r = _kyberRoute(address(nvda), address(usdg), 1e18, box);
        kyber.setRate(1e18 / 1e10); // 1e18 NVDA wei -> 100e6 USDG units
        nvda.mint(box, 1); // the griefer's front-run
        vm.prank(keeperA);
        route.openAndSell(o, KYBER_ID, r);
        assertEq(RhSellBox(payable(box)).state(), 1);
        assertEq(nvda.balanceOf(box), 1);
        vm.prank(keeperA);
        route.sweepSell{value: FEE}(o, address(nvda));
        (address from, bytes32 to, uint256 amount) = _lastWarp();
        assertEq(from, nvdaRouter);
        assertEq(to, USER);
        assertEq(amount, 1);
        assertEq(nvda.balanceOf(box), 0);
    }

    /// The new amountIn parameter cannot short the user: the keeper must consume the order's guaranteed arrival, and
    /// cannot spend more than the box holds.
    function test_B1_amountIn_bounds() public {
        BuyOrder memory o = _buyOrder(40e6);
        address box = route.buyBoxOf(o);
        _fund(box, 50e6);
        uint256 low = 40e6 - o.keeperFee - 1; // used = minIn - 1
        vm.prank(keeperA);
        vm.expectRevert(abi.encodeWithSelector(RhBoxBase.Short.selector, 40e6 - 1, 40e6));
        route.openAndBuy{value: FEE}(o, KYBER_ID, low, _kyberRoute(address(usdg), address(nvda), low, box));
        uint256 high = 50e6 - o.keeperFee + 1;
        vm.prank(keeperA);
        vm.expectRevert(abi.encodeWithSelector(RhBoxBase.Short.selector, 50e6, 50e6 + 1));
        route.openAndBuy{value: FEE}(o, KYBER_ID, high, _kyberRoute(address(usdg), address(nvda), high, box));
        vm.prank(keeperA);
        vm.expectRevert(abi.encodeWithSelector(RhBoxBase.Short.selector, 50e6, o.keeperFee));
        route.openAndBuy{value: FEE}(o, KYBER_ID, 0, _kyberRoute(address(usdg), address(nvda), 0, box));
        // a keeper that swaps only the guaranteed part leaves the rest to the user (sweep), never to itself
        uint256 mid = 40e6 - o.keeperFee;
        vm.prank(keeperA);
        route.openAndBuy{value: FEE}(o, KYBER_ID, mid, _kyberRoute(address(usdg), address(nvda), mid, box));
        assertEq(usdg.balanceOf(keeperA), o.keeperFee);
        assertEq(usdg.balanceOf(box), 10e6);
        // since audit M-2 a USDG sweep pays its caller one keeper fee (it fronts the bridge fee). A keeper that swaps
        // short and sweeps therefore earns at most one more capped fee, never the remainder.
        vm.prank(keeperA);
        route.sweepBuy{value: FEE}(o, address(usdg));
        (,, uint256 amount) = _lastWarp();
        assertEq(amount, 10e6 - o.keeperFee);
        assertEq(usdg.balanceOf(keeperA), 2 * o.keeperFee);
    }

    // ───────────────────────────── I4: the keeper cannot pick a worse price ─────────────────────────────

    function testFuzz_buy_never_below_the_users_floor(uint96 deposit, uint16 payBps, uint16 feeBps, uint32 kf) public {
        uint256 dep = bound(deposit, 1e6, 1_000_000e6);
        BuyOrder memory o = _buyOrder(dep * 99 / 100);
        o.feeBps = uint16(bound(feeBps, 0, 100));
        o.keeperFee = bound(kf, 0, 1e6);
        o.minRate = PAR * 99 / 100;
        address box = route.buyBoxOf(o);
        _fund(box, dep);
        if (dep <= o.keeperFee + 1) return;
        uint256 amountIn = _amountIn(o, dep);
        uint256 fee = amountIn * o.feeBps / 10_000;
        kyber.setPayBps(bound(payBps, 9_000, 11_000));
        uint256 floor = amountIn * o.minRate / 1e18;
        vm.prank(keeperA);
        try route.openAndBuy{value: FEE}(o, KYBER_ID, amountIn, _kyberRoute(address(usdg), address(nvda), amountIn, box)) {
            (,, uint256 amount) = _lastWarp();
            assertGe(amount, floor, "below floor");
            assertEq(usdg.balanceOf(keeperA), o.keeperFee);
            assertEq(usdg.balanceOf(feeTo), fee);
            assertLe(fee, amountIn / 100);
            assertEq(usdg.balanceOf(box), dep - amountIn - fee - o.keeperFee);
        } catch {
            assertEq(usdg.balanceOf(box), dep, "a failed buy moves nothing");
            assertEq(box.code.length, 0, "and leaves no box behind");
        }
    }

    function testFuzz_sell_never_below_minOut(uint16 payBps, uint16 feeBps) public {
        _seed(10e18);
        SellOrder memory o = _sellOrder(1e18, 99e6, 97e6);
        o.feeBps = uint16(bound(feeBps, 0, 100));
        address box = route.sellBoxOf(o);
        _release(SN_NVDA, nvdaRouter, box, 1e18);
        uint256 pay = 100e6 * bound(payBps, 9_000, 11_000) / 10_000;
        vm.prank(keeperA);
        try route.openAndSell(o, DELTA_ID, _genericRoute(address(nvda), address(usdg), 1e18, pay, box)) {
            assertGe(pay, o.minOut);
            assertEq(usdg.balanceOf(lsReceiver), 97e6);
            assertEq(usdg.balanceOf(feeTo), pay * o.feeBps / 10_000);
            assertEq(usdg.balanceOf(keeperA), o.keeperFee);
            assertEq(usdg.balanceOf(box), pay - pay * o.feeBps / 10_000 - o.keeperFee - 97e6, "the surplus stays the user's");
        } catch {
            assertEq(nvda.balanceOf(box), 1e18);
            assertEq(box.code.length, 0);
        }
    }

    // ───────────────────────────── I1/I3: fees once, to the right party ─────────────────────────────

    function test_refund_caller_cannot_collect_twice_by_reentering() public {
        BuyOrder memory o = _buyOrder(10e6);
        address box = route.buyBoxOf(o);
        _fund(box, 20e6);
        vm.warp(o.deadline + GRACE + 1);
        ReenteringCaller c = new ReenteringCaller(route);
        vm.deal(address(c), 1 ether);
        c.go{value: FEE + 1}(o, address(usdg)); // the 1 wei over the fee comes back and triggers receive()
        assertTrue(c.reentryBlocked());
        assertEq(usdg.balanceOf(address(c)), o.keeperFee, "one keeper fee");
        assertEq(RhBuyBox(payable(box)).state(), 2);
        (,, uint256 amount) = _lastWarp();
        assertEq(amount, 20e6 - o.keeperFee);
    }

    function test_no_fee_after_a_buy_on_refund_sweep_or_return() public {
        BuyOrder memory o = _buyOrder(10e6);
        address box = route.buyBoxOf(o);
        _fund(box, 20e6);
        _buy(o);
        _fund(box, 5e6); // late Layerswap top-up
        vm.warp(o.deadline + GRACE + 1);
        vm.prank(stranger);
        vm.expectRevert(RhBoxBase.Done.selector);
        route.refundBuy{value: FEE}(o);
        uint256 s0 = usdg.balanceOf(stranger);
        vm.prank(stranger);
        route.sweepBuy{value: FEE}(o, address(usdg));
        assertEq(usdg.balanceOf(stranger), s0 + o.keeperFee, "a USDG sweep pays the keeper fee, no platform fee (audit M-2)");
        (,, uint256 amount) = _lastWarp();
        assertEq(amount, 5e6 - o.keeperFee);
    }

    // ───────────────────────────── I6/I7: no unbacked or unlimited release ─────────────────────────────

    function test_every_forged_release_path_fails() public {
        _seed(10e18);
        bytes memory body = abi.encodePacked(bytes32(uint256(uint160(stranger))), uint256(1e18));
        // direct call to the collateral router (not the mailbox)
        vm.prank(stranger);
        vm.expectRevert();
        IRouterHandle(nvdaRouter).handle(SN, SN_NVDA, body);
        // through the mailbox from a Starknet contract that is not the enrolled S- token
        vm.expectRevert();
        mailbox.inbound(SN, SN_TSLA, nvdaRouter, body);
        // from another origin domain, with the enrolled sender
        vm.expectRevert();
        mailbox.inbound(1, SN_NVDA, nvdaRouter, body);
        // the guard's bucket cannot be drained by strangers calling verify
        bytes memory m = mailbox.messageFrom(SN, SN_NVDA, nvdaRouter, body);
        vm.prank(stranger);
        vm.expectRevert(SStockGuardIsm.OnlyMailbox.selector);
        guard.verify("", m);
        // when the default ISM says no, nothing lands
        defaultIsm.set(false);
        vm.expectRevert();
        mailbox.inbound(SN, SN_NVDA, nvdaRouter, body);
        assertEq(nvda.balanceOf(stranger), 0);
        assertEq(nvda.balanceOf(nvdaRouter), 10e18);
    }

    function test_a_paused_guard_holds_releases_and_cannot_be_unpaused_by_the_pauser() public {
        _seed(10e18);
        vm.prank(pauser);
        guard.pause(uint64(vm.getBlockTimestamp() + 1 days));
        bytes memory body = abi.encodePacked(bytes32(uint256(uint160(stranger))), uint256(1e18));
        vm.expectRevert();
        mailbox.inbound(SN, SN_NVDA, nvdaRouter, body);
        vm.prank(pauser);
        vm.expectRevert();
        guard.unpause();
        vm.prank(owner);
        vm.expectRevert();
        guard.pause(uint64(vm.getBlockTimestamp() + 3 days + 1)); // beyond MAX_PAUSE
        vm.warp(vm.getBlockTimestamp() + 1 days + 1);
        mailbox.inbound(SN, SN_NVDA, nvdaRouter, body); // the held message is delivered later, not lost
        assertEq(nvda.balanceOf(stranger), 1e18);
    }

    // ───────────────────────────── rescue: only the user, only after the deadline ─────────────────────────────

    function test_rescue_cannot_reach_bought_stock_or_preempt_the_keeper() public {
        BuyOrder memory o = _buyOrder(10e6);
        address box = route.buyBoxOf(o);
        _fund(box, 20e6);
        bytes memory body =
            abi.encode(KIND_BUY, abi.encode(o), ACTION_PAY_TO_EVM, stranger, bytes32(0), address(0), uint256(0), uint64(0), uint64(1));
        // before the deadline a request is accepted (review B-F1) and stops the keeper's fill while it is pending;
        // a forged one is the guardian's to veto, which reopens the fill
        mailbox.inbound(SN, USER, address(route), body);
        uint256 amountIn = _amountIn(o, usdg.balanceOf(box));
        bytes memory kr = _kyberRoute(address(usdg), address(nvda), amountIn, box);
        vm.prank(keeperA);
        vm.expectRevert(RhStockRoute.RescuePending.selector);
        route.openAndBuy{value: FEE}(o, KYBER_ID, amountIn, kr);
        vm.prank(guardian);
        route.vetoRescue(box);
        _buy(o);
        vm.warp(o.deadline + 1);
        body = abi.encode(KIND_BUY, abi.encode(o), ACTION_PAY_TO_EVM, stranger, bytes32(0), address(0), uint256(0), uint64(0), uint64(2));
        mailbox.inbound(SN, USER, address(route), body); // the user's own request, now delivered
        vm.warp(vm.getBlockTimestamp() + 2 hours);
        route.executeRescue(KIND_BUY, abi.encode(o), new address[](0));
        assertEq(usdg.balanceOf(stranger), 0, "the bought order left nothing to rescue");
        assertEq(nvda.balanceOf(stranger), 0);
        route.executeRescue(KIND_BUY, abi.encode(o), new address[](0)); // re-runnable within the window: still nothing
        assertEq(usdg.balanceOf(stranger), 0);
    }

    // ───────────────────────────── L*: limitations that stay (documented) ─────────────────────────────

    /// L1: an order whose Starknet user is not a felt (0 or >= 2^251) can never be bought, refunded or rescued: USDG paid
    /// into its box is stuck. Only the browser builds orders, from the connected Starknet account, so this needs a bug
    /// in our own client; the box cannot prove who else would be entitled.
    function test_L1_invalid_felt_user_box_is_stuck() public {
        BuyOrder memory o = _buyOrder(1e6);
        o.snUser = bytes32(0);
        address box = route.buyBoxOf(o);
        _fund(box, 5e6);
        vm.warp(o.deadline + GRACE + 1);
        vm.expectRevert(RhBoxBase.BadOrder.selector);
        route.refundBuy{value: FEE}(o);
        bytes memory body =
            abi.encode(KIND_BUY, abi.encode(o), ACTION_PAY_TO_EVM, stranger, bytes32(0), address(0), uint256(0), uint64(0), uint64(1));
        vm.expectRevert();
        mailbox.inbound(SN, bytes32(0), address(route), body);
        assertEq(usdg.balanceOf(box), 5e6);
    }

    /// L2: the token issuer can freeze a box (or the router). A frozen box cannot buy, refund or rescue until unfrozen.
    function test_L2_issuer_freeze_blocks_every_path_until_lifted() public {
        BuyOrder memory o = _buyOrder(1e6);
        address box = route.buyBoxOf(o);
        _fund(box, 5e6);
        usdg.setBlocked(box, true);
        vm.warp(o.deadline + GRACE + 1);
        vm.expectRevert();
        route.refundBuy{value: FEE}(o);
        usdg.setBlocked(box, false);
        route.refundBuy{value: FEE}(o);
        assertEq(usdg.balanceOf(box), 0);
    }

    /// L3: a Depository that pulls anything but the exact amount makes the sale revert (DepositMismatch); the stock goes
    /// back as S- after the deadline instead.
    function test_L3_depository_mismatch_reverts_then_returns() public {
        _seed(10e18);
        SellOrder memory o = _sellOrder(1e18, 99e6, 98e6);
        address box = route.sellBoxOf(o);
        _release(SN_NVDA, nvdaRouter, box, 1e18);
        depository.setPullBps(9_999);
        vm.prank(keeperA);
        vm.expectRevert(abi.encodeWithSelector(RhBoxBase.DepositMismatch.selector, 98e6 * 9_999 / 10_000, 98e6));
        route.openAndSell(o, DELTA_ID, _genericRoute(address(nvda), address(usdg), 1e18, 100e6, box));
        vm.warp(o.deadline + GRACE + 1);
        route.returnSell{value: FEE}(o);
        (address from, bytes32 to, uint256 amount) = _lastWarp();
        assertEq(from, nvdaRouter);
        assertEq(to, USER);
        assertEq(amount, 1e18);
    }

    /// L4: ETH sent straight to a box is not paid to the keeper/caller and has no exit (boxes only move ERC-20s).
    function test_L4_stray_eth_in_a_box_stays() public {
        BuyOrder memory o = _buyOrder(10e6);
        address box = route.buyBoxOf(o);
        _fund(box, 20e6);
        vm.deal(box, 1 ether);
        uint256 eth0 = keeperA.balance;
        _buy(o);
        assertEq(keeperA.balance, eth0 - FEE);
        assertEq(box.balance, 1 ether);
    }

    /// L5: one release larger than a route's hourly capacity is refused by the guard until the owner loosens the bucket
    /// (2-day delay). The message is not lost; the UI must cap a single sell below the capacity.
    function test_L5_release_over_capacity_waits_for_a_loosen() public {
        _seed(200e18);
        bytes memory body = abi.encodePacked(bytes32(uint256(uint160(stranger))), uint256(150e18));
        vm.expectRevert();
        mailbox.inbound(SN, SN_NVDA, nvdaRouter, body);
        vm.warp(vm.getBlockTimestamp() + 1 days);
        vm.expectRevert();
        mailbox.inbound(SN, SN_NVDA, nvdaRouter, body);
        vm.prank(owner);
        guard.queueLoosen(nvdaRouter, 200e18, 1 hours);
        vm.warp(vm.getBlockTimestamp() + 2 days);
        guard.applyLoosen(nvdaRouter);
        vm.warp(vm.getBlockTimestamp() + 1 hours);
        mailbox.inbound(SN, SN_NVDA, nvdaRouter, body);
        assertEq(nvda.balanceOf(stranger), 150e18);
    }
}
