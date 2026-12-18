// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {StockRouteBase} from "./StockRouteBase.sol";
import {SketchFrontBuyBox} from "./FastLaneSketch.sol";
import {RhStockRoute} from "../../src/stockroute/RhStockRoute.sol";
import {RhBoxBase} from "../../src/stockroute/RhBoxBase.sol";
import {RhBuyBox} from "../../src/stockroute/RhBuyBox.sol";
import {BuyOrder, SellOrder, KIND_BUY, KIND_HOME, ACTION_PAY_TO_EVM, ACTION_LAYERSWAP} from "../../src/stockroute/lib/Types.sol";

/// Round-2 hostile self-audit. R1-R3 were written against the code BEFORE the fix and failed there (see the deploy doc,
/// "Audit round 2"); they pass now. LANE-* cover the fast-lane extension point added for v2.
contract RhStockRouteAudit2Test is StockRouteBase {
    function _body(
        uint8 kind,
        bytes memory order,
        uint8 action,
        address payTo,
        bytes32 lsId,
        address recv,
        uint256 amt,
        uint64 lsExpiry,
        uint64 seq
    ) internal pure returns (bytes memory) {
        return abi.encode(kind, order, action, payTo, lsId, recv, amt, lsExpiry, seq);
    }

    function _payBody(uint8 kind, bytes memory order, address payTo, uint64 seq) internal pure returns (bytes memory) {
        return _body(kind, order, ACTION_PAY_TO_EVM, payTo, 0, address(0), 0, 0, seq);
    }

    // ───────────────────────────── R1: delivery order is the relayer's choice ─────────────────────────────

    /// Anyone relays, so anyone picks the delivery ORDER of a user's rescue messages. The user asks for payTo A, then
    /// changes their mind and asks for payTo B; a relayer delivers B first, then the stale A. Before the fix A won.
    function test_R1_stale_rescue_request_cannot_override_a_newer_one() public {
        BuyOrder memory o = _buyOrder(10e6);
        address box = route.buyBoxOf(o);
        _fund(box, 40e6);
        vm.warp(o.deadline + 1);
        address a = makeAddr("oldAddressTheUserAbandoned");
        address b = makeAddr("newAddress");
        bytes memory m1 = mailbox.messageFrom(SN, USER, address(route), _payBody(KIND_BUY, abi.encode(o), a, 1));
        bytes memory m2 = mailbox.messageFrom(SN, USER, address(route), _payBody(KIND_BUY, abi.encode(o), b, 2));
        mailbox.process("", m2);
        vm.expectRevert(RhStockRoute.Stale.selector);
        mailbox.process("", m1);
        (,, address p,,,,,,) = route.rescueOf(box);
        assertEq(p, b, "the user's latest request must stand");
        assertEq(route.rescueSeq(box), 2);
    }

    /// After the newer request executed, a held-back stale LAYERSWAP request used to re-arm the box and deposit a later
    /// delivery into the old swap.
    function test_R1b_executed_rescue_is_not_rearmed_by_a_stale_message() public {
        BuyOrder memory o = _buyOrder(10e6);
        address box = route.buyBoxOf(o);
        _fund(box, 20e6);
        vm.warp(o.deadline + GRACE + 1);
        uint64 exp = uint64(vm.getBlockTimestamp() + 5 hours);
        bytes memory stale = mailbox.messageFrom(
            SN, USER, address(route), _body(KIND_BUY, abi.encode(o), ACTION_LAYERSWAP, address(0), keccak256("old"), lsReceiver, 20e6, exp, 1)
        );
        bytes memory fresh = mailbox.messageFrom(
            SN, USER, address(route), _body(KIND_BUY, abi.encode(o), ACTION_LAYERSWAP, address(0), keccak256("new"), lsReceiver, 20e6, exp, 2)
        );
        mailbox.process("", fresh);
        vm.warp(vm.getBlockTimestamp() + 2 hours);
        route.executeRescue(KIND_BUY, abi.encode(o), new address[](0));
        assertEq(depository.count(), 1);
        _fund(box, 20e6); // a late Layerswap delivery lands afterwards
        vm.expectRevert(RhStockRoute.Stale.selector);
        mailbox.process("", stale);
        vm.expectRevert(RhStockRoute.NoRescue.selector);
        route.executeRescue(KIND_BUY, abi.encode(o), new address[](0));
        assertEq(depository.count(), 1, "a stale request must not deposit into the old swap");
        route.refundBuy{value: FEE}(o); // the late USDG goes home the normal way
        assertEq(usdg.balanceOf(box), 0);
    }

    /// seq must strictly increase per box; 0 is never accepted.
    function test_R1c_seq_must_strictly_increase_and_zero_is_refused() public {
        BuyOrder memory o = _buyOrder(10e6);
        vm.warp(o.deadline + 1);
        vm.expectRevert(RhStockRoute.Stale.selector);
        mailbox.inbound(SN, USER, address(route), _payBody(KIND_BUY, abi.encode(o), stranger, 0));
        mailbox.inbound(SN, USER, address(route), _payBody(KIND_BUY, abi.encode(o), stranger, 5));
        vm.expectRevert(RhStockRoute.Stale.selector);
        mailbox.inbound(SN, USER, address(route), _payBody(KIND_BUY, abi.encode(o), stranger, 5));
        mailbox.inbound(SN, USER, address(route), _payBody(KIND_BUY, abi.encode(o), stranger, 6));
    }

    // ───────────────────────────── R2: the caller of executeRescue picks `extra` ─────────────────────────────

    /// executeRescue was one-shot and its caller picks the `extra` token list. A front-runner executed the user's
    /// PAY_TO_EVM rescue with no extras: the other tokens stayed behind and needed a new 10-STRK, 2-hour request.
    function test_R2_front_running_executeRescue_cannot_strand_extra_tokens() public {
        address home = route.homeBoxOf(USER);
        usdg.mint(home, 3e6);
        tsla.mint(home, 2e18);
        address payTo = makeAddr("usersEvm");
        mailbox.inbound(SN, USER, address(route), _payBody(KIND_HOME, abi.encode(USER), payTo, 1));
        vm.warp(vm.getBlockTimestamp() + 2 hours);
        vm.prank(stranger);
        route.executeRescue(KIND_HOME, abi.encode(USER), new address[](0)); // the front-run
        assertEq(usdg.balanceOf(payTo), 3e6);
        address[] memory extra = new address[](1);
        extra[0] = address(tsla);
        route.executeRescue(KIND_HOME, abi.encode(USER), extra);
        assertEq(tsla.balanceOf(payTo), 2e18, "the user's extra token must still be rescuable");
    }

    /// The window is bounded: an old PAY_TO_EVM request does not keep catching deliveries forever.
    function test_R2b_pay_to_evm_window_closes() public {
        address home = route.homeBoxOf(USER);
        usdg.mint(home, 3e6);
        mailbox.inbound(SN, USER, address(route), _payBody(KIND_HOME, abi.encode(USER), stranger, 1));
        vm.warp(vm.getBlockTimestamp() + 2 hours + 1 days + 1);
        vm.expectRevert(RhStockRoute.TooLate.selector);
        route.executeRescue(KIND_HOME, abi.encode(USER), new address[](0));
        vm.prank(keeperA);
        route.flushHome{value: FEE}(USER, address(usdg)); // the normal path still works
        assertEq(usdg.balanceOf(home), 0);
    }

    // ───────────────────────────── R3: Layerswap swap expiry ─────────────────────────────

    /// A LAYERSWAP rescue could execute after the user's Layerswap swap expired (a guard pause or a slow relay held the
    /// message): the box then deposited into a dead swap. Now the request carries the swap's expiry.
    function test_R3_layerswap_rescue_never_deposits_into_an_expired_swap() public {
        BuyOrder memory o = _buyOrder(10e6);
        address box = route.buyBoxOf(o);
        _fund(box, 20e6);
        vm.warp(o.deadline + 1);
        uint64 exp = uint64(vm.getBlockTimestamp() + 5 hours); // the browser created the swap now
        bytes memory m = mailbox.messageFrom(
            SN, USER, address(route), _body(KIND_BUY, abi.encode(o), ACTION_LAYERSWAP, address(0), keccak256("swap"), lsReceiver, 20e6, exp, 1)
        );
        vm.warp(vm.getBlockTimestamp() + 7 hours); // the message was held (pause, relayer down)
        vm.expectRevert(RhStockRoute.BadRescue.selector);
        mailbox.process("", m);
        assertEq(depository.count(), 0, "no deposit into a swap that expired");
    }

    /// Accepted in time, but nobody executed it before the swap expired: refused at execution too.
    function test_R3b_layerswap_rescue_refused_after_expiry_at_execution() public {
        BuyOrder memory o = _buyOrder(10e6);
        address box = route.buyBoxOf(o);
        _fund(box, 20e6);
        vm.warp(o.deadline + 1);
        uint64 exp = uint64(vm.getBlockTimestamp() + 3 hours);
        mailbox.inbound(
            SN, USER, address(route), _body(KIND_BUY, abi.encode(o), ACTION_LAYERSWAP, address(0), keccak256("swap"), lsReceiver, 20e6, exp, 1)
        );
        vm.warp(uint256(exp) + 1);
        vm.expectRevert(RhStockRoute.TooLate.selector);
        route.executeRescue(KIND_BUY, abi.encode(o), new address[](0));
        assertEq(depository.count(), 0);
    }

    // ───────────────────────────── lanes (fast-lane extension point) ─────────────────────────────

    function _lane1() internal returns (address b) {
        vm.prank(owner);
        (b,) = route.addLane(1, type(SketchFrontBuyBox).creationCode, "");
    }

    function test_LANE_unknown_lane_is_refused_everywhere() public {
        BuyOrder memory o = _buyOrder(10e6);
        o.lane = 7;
        vm.expectRevert(RhStockRoute.NoLane.selector);
        route.buyBoxOf(o);
        vm.prank(keeperA);
        vm.expectRevert(RhStockRoute.LaneOff.selector);
        route.openAndBuy(o, KYBER_ID, 1, "");
        vm.warp(o.deadline + GRACE + 1);
        vm.expectRevert(RhStockRoute.NoLane.selector);
        route.refundBuy(o);
    }

    function test_LANE_add_is_owner_only_add_only_and_bound_to_this_factory() public {
        bytes memory code = type(SketchFrontBuyBox).creationCode;
        vm.prank(stranger);
        vm.expectRevert(RhStockRoute.Unauthorized.selector);
        route.addLane(1, code, "");
        vm.prank(owner);
        vm.expectRevert(RhStockRoute.BadConfig.selector);
        route.addLane(0, code, ""); // lane 0 is fixed
        vm.prank(owner);
        vm.expectRevert(RhStockRoute.BadConfig.selector);
        route.addLane(1, "", "");
        address b = _lane1();
        vm.prank(owner);
        vm.expectRevert(RhStockRoute.BadConfig.selector);
        route.addLane(1, type(RhBuyBox).creationCode, ""); // add-only: a lane's code never changes
        assertEq(route.buyImplOf(1), b);
        assertEq(route.sellImplOf(1), route.SELL_IMPL(), "empty code reuses lane 0's side");
        assertTrue(route.isLaneImpl(b));
        // the factory supplies the immutables: a lane cannot pick its own fee recipient, caps or depository
        assertEq(RhBoxBase(payable(b)).FACTORY(), address(route));
        assertEq(RhBoxBase(payable(b)).USDG(), address(usdg));
        assertEq(RhBoxBase(payable(b)).FEE_RECIPIENT(), route.FEE_RECIPIENT());
        assertEq(RhBoxBase(payable(b)).MAX_FEE_BPS(), route.MAX_FEE_BPS());
        assertEq(RhBoxBase(payable(b)).MAX_KEEPER_FEE(), route.MAX_KEEPER_FEE());
        assertEq(RhBoxBase(payable(b)).LS_DEPOSITORY(), route.LS_DEPOSITORY());
        // the implementation itself is locked
        vm.prank(address(route));
        vm.expectRevert(RhBoxBase.Done.selector);
        RhBoxBase(payable(b)).init(bytes32(uint256(9)));
    }

    function test_LANE_adding_a_lane_never_moves_a_lane0_box() public {
        BuyOrder memory o = _buyOrder(10e6);
        address before = route.buyBoxOf(o);
        _lane1();
        assertEq(route.buyBoxOf(o), before);
        o.lane = 1;
        assertTrue(route.buyBoxOf(o) != before, "the lane is in the order hash and picks the implementation");
    }

    function test_LANE_switch_gates_fills_only_and_guardian_can_only_switch_off() public {
        _lane1();
        BuyOrder memory o = _buyOrder(10e6);
        o.lane = 1;
        address box = route.buyBoxOf(o);
        _fund(box, 20e6);
        assertFalse(route.laneOn(1), "a new lane starts off");
        vm.prank(keeperA);
        vm.expectRevert(RhStockRoute.LaneOff.selector);
        route.openAndBuy(o, KYBER_ID, 1, "");
        vm.prank(guardian);
        vm.expectRevert(RhStockRoute.Unauthorized.selector);
        route.setLane(1, true);
        vm.prank(owner);
        route.setLane(1, true);
        assertTrue(route.laneOn(1));
        vm.prank(guardian);
        route.setLane(1, false);
        // refunds never depend on the switch
        vm.warp(o.deadline + GRACE + 1);
        route.refundBuy{value: FEE}(o);
        assertEq(usdg.balanceOf(box), 0);
    }

    function test_LANE_guardian_can_stop_lane0_fills_but_not_refunds_or_rescues() public {
        vm.prank(guardian);
        route.setLane(0, false);
        BuyOrder memory o = _buyOrder(10e6);
        address box = route.buyBoxOf(o);
        _fund(box, 20e6);
        uint256 amountIn = _amountIn(o, 20e6);
        bytes memory r = _kyberRoute(address(usdg), address(nvda), amountIn, box);
        vm.prank(keeperA);
        vm.expectRevert(RhStockRoute.LaneOff.selector);
        route.openAndBuy{value: FEE}(o, KYBER_ID, amountIn, r);
        SellOrder memory s = _sellOrder(1e18, 1, 1);
        vm.prank(keeperA);
        vm.expectRevert(RhStockRoute.LaneOff.selector);
        route.openAndSell(s, KYBER_ID, "");
        vm.warp(o.deadline + 1);
        mailbox.inbound(SN, USER, address(route), _payBody(KIND_BUY, abi.encode(o), stranger, 1));
        vm.warp(vm.getBlockTimestamp() + 2 hours);
        route.executeRescue(KIND_BUY, abi.encode(o), new address[](0));
        assertEq(usdg.balanceOf(stranger), 20e6);
        vm.prank(owner);
        route.setLane(0, true);
        assertTrue(route.laneOn(0));
    }

    /// The v2 shape end to end on the v1 factory: the keeper fronts, the buy lands before Layerswap does, the late
    /// Layerswap USDG repays the fronter first. No factory change was needed.
    function test_LANE_fast_lane_sketch_fronts_then_is_repaid_from_the_box() public {
        _lane1();
        vm.prank(owner);
        route.setLane(1, true);
        BuyOrder memory o = _buyOrder(20e6);
        o.lane = 1;
        address box = route.buyBoxOf(o);
        assertEq(usdg.balanceOf(box), 0, "Layerswap has not delivered yet");
        uint256 amountIn = 20e6 - o.keeperFee;
        usdg.mint(keeperA, 20e6);
        vm.prank(keeperA);
        usdg.approve(box, 20e6); // to the predicted box address
        bytes memory r = _kyberRoute(address(usdg), address(nvda), amountIn, box);
        uint256 k0 = usdg.balanceOf(keeperA);
        vm.prank(keeperA);
        route.openAndBuy{value: FEE}(o, KYBER_ID, amountIn, r);
        assertEq(SketchFrontBuyBox(payable(box)).owed(), 20e6);
        assertEq(usdg.balanceOf(keeperA), k0 - 20e6 + o.keeperFee, "fronted 20, earned the keeper fee");
        (, bytes32 to, uint256 amt) = _lastWarp();
        assertEq(to, USER, "the stock left for Starknet already");
        assertGt(amt, 0);
        _fund(box, 20e6); // Layerswap lands ~14 s later
        vm.prank(keeperA); // a sweep is the keeper's during the grace (audit H1); the box repays the fronter
        route.sweepBuy(o, address(usdg));
        assertEq(usdg.balanceOf(keeperA), k0 + o.keeperFee, "the fronter is whole");
        assertEq(SketchFrontBuyBox(payable(box)).owed(), 0);
    }

    // ───────────────────────────── Layerswap per-deposit cap (refund-address gap, owner decision) ─────────────────────

    function test_LS_cap_bounds_one_deposit_and_only_the_owner_raises_it() public {
        assertEq(route.maxLsDeposit(), 50_000e6);
        vm.prank(guardian);
        route.setMaxLsDeposit(50e6);
        vm.prank(guardian);
        vm.expectRevert(RhStockRoute.Unauthorized.selector);
        route.setMaxLsDeposit(60e6); // the guardian can only lower it
        vm.prank(stranger);
        vm.expectRevert(RhStockRoute.Unauthorized.selector);
        route.setMaxLsDeposit(1e6);
        uint256 bound = route.LS_DEPOSIT_BOUND();
        vm.prank(owner);
        vm.expectRevert(RhStockRoute.BadConfig.selector);
        route.setMaxLsDeposit(bound + 1);

        nvda.mint(nvdaRouter, 10e18);
        SellOrder memory o = _sellOrder(1e18, 99e6, 98e6); // deposit 98 > cap 50
        address box = route.sellBoxOf(o);
        _release(SN_NVDA, nvdaRouter, box, 1e18);
        bytes memory r = _genericRoute(address(nvda), address(usdg), 1e18, 100e6, box);
        vm.prank(keeperA);
        vm.expectRevert(abi.encodeWithSelector(RhBoxBase.TooBig.selector, 98e6, 50e6));
        route.openAndSell(o, DELTA_ID, r);
        vm.prank(owner);
        route.setMaxLsDeposit(100e6);
        vm.prank(keeperA);
        route.openAndSell(o, DELTA_ID, r);
        assertEq(depository.count(), 1);
    }

    function test_LS_cap_also_bounds_a_layerswap_rescue() public {
        vm.prank(guardian);
        route.setMaxLsDeposit(10e6);
        BuyOrder memory o = _buyOrder(10e6);
        address box = route.buyBoxOf(o);
        _fund(box, 20e6);
        vm.warp(o.deadline + 1);
        uint64 exp = uint64(vm.getBlockTimestamp() + 5 hours);
        mailbox.inbound(
            SN, USER, address(route), _body(KIND_BUY, abi.encode(o), ACTION_LAYERSWAP, address(0), bytes32(uint256(30_264_583)), lsReceiver, 20e6, exp, 1)
        );
        vm.warp(vm.getBlockTimestamp() + 2 hours);
        vm.expectRevert(abi.encodeWithSelector(RhBoxBase.TooBig.selector, 20e6, 10e6));
        route.executeRescue(KIND_BUY, abi.encode(o), new address[](0));
        mailbox.inbound(SN, USER, address(route), _payBody(KIND_BUY, abi.encode(o), stranger, 2)); // the user's other way out
        vm.warp(vm.getBlockTimestamp() + 2 hours);
        route.executeRescue(KIND_BUY, abi.encode(o), new address[](0));
        assertEq(usdg.balanceOf(stranger), 20e6);
    }

    // ───────────────────────────── review B fixes ─────────────────────────────

    /// B-F1: a pending request pauses fills and every permissionless exit of its box; a veto, or the request's window
    /// closing unexecuted, reopens them (value is never stuck behind a dead request).
    function test_B1_pending_rescue_pauses_exits_and_a_veto_or_the_window_end_reopens_them() public {
        BuyOrder memory o = _buyOrder(10e6);
        address box = route.buyBoxOf(o);
        _fund(box, 40e6);
        vm.warp(o.deadline + GRACE + 1);
        mailbox.inbound(SN, USER, address(route), _payBody(KIND_BUY, abi.encode(o), stranger, 1));
        assertTrue(route.rescuePending(box));
        vm.expectRevert(RhStockRoute.RescuePending.selector);
        route.refundBuy{value: FEE}(o);
        vm.expectRevert(RhStockRoute.RescuePending.selector);
        route.sweepBuy{value: FEE}(o, address(usdg));
        (,,,,,,, uint64 nb,) = route.rescueOf(box);
        vm.warp(uint256(nb) + route.RESCUE_WINDOW() + 1); // never executed: the window closes
        assertFalse(route.rescuePending(box));
        route.refundBuy{value: FEE}(o);
        assertEq(usdg.balanceOf(box), 0);

        BuyOrder memory o2 = _buyOrder(11e6);
        address box2 = route.buyBoxOf(o2);
        _fund(box2, 20e6);
        vm.warp(o2.deadline + GRACE + 1);
        mailbox.inbound(SN, USER, address(route), _payBody(KIND_BUY, abi.encode(o2), stranger, 1));
        vm.expectRevert(RhStockRoute.RescuePending.selector);
        route.refundBuy{value: FEE}(o2);
        vm.prank(guardian);
        route.vetoRescue(box2);
        assertFalse(route.rescuePending(box2));
        route.refundBuy{value: FEE}(o2);
        assertEq(usdg.balanceOf(box2), 0);
    }

    /// B-F2: a veto puts the box's seq back, so a vetoed forged maximal seq cannot lock the user out, while a stale
    /// request below the restored seq is still refused.
    function test_B2_veto_restores_the_seq_and_staleness_still_holds() public {
        BuyOrder memory o = _buyOrder(10e6);
        address box = route.buyBoxOf(o);
        _fund(box, 40e6);
        vm.warp(o.deadline + 1);
        mailbox.inbound(SN, USER, address(route), _payBody(KIND_BUY, abi.encode(o), stranger, 5));
        mailbox.inbound(SN, USER, address(route), _payBody(KIND_BUY, abi.encode(o), stranger, type(uint64).max));
        assertEq(route.rescueSeq(box), type(uint64).max);
        vm.prank(guardian);
        route.vetoRescue(box);
        assertEq(route.rescueSeq(box), 5);
        vm.expectRevert(RhStockRoute.Stale.selector);
        mailbox.inbound(SN, USER, address(route), _payBody(KIND_BUY, abi.encode(o), stranger, 5));
        address payTo = makeAddr("usersEvmWallet");
        mailbox.inbound(SN, USER, address(route), _payBody(KIND_BUY, abi.encode(o), payTo, 6));
        vm.warp(vm.getBlockTimestamp() + 2 hours);
        route.executeRescue(KIND_BUY, abi.encode(o), new address[](0));
        assertEq(usdg.balanceOf(payTo), 40e6);
    }
}
