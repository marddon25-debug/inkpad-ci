// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {StockRouteBase} from "./StockRouteBase.sol";
import {RhStockRoute} from "../../src/stockroute/RhStockRoute.sol";
import {RhBoxBase} from "../../src/stockroute/RhBoxBase.sol";
import {RhSellBox} from "../../src/stockroute/RhSellBox.sol";
import {RhSolverSellBox} from "../../src/stockroute/RhSolverSellBox.sol";
import {RhSolverDesk} from "../../src/stockroute/RhSolverDesk.sol";
import {RhKeeperRelay} from "../../src/stockroute/RhKeeperRelay.sol";
import {SellOrder, Venue} from "../../src/stockroute/lib/Types.sol";

/// STARKPad stocks fast lane (design S): the settlement of a fast SELL through route B's keeper-announced path, so it
/// draws on the sale reserve of SStockGuardIsm (what was built instead of the spec's net-flow "CreditHook").
///   Starknet: StockEscrow.fill_sell pays the user and burns the S- tokens to `rh_recipient` = the order's fast box.
///   Robinhood: a route keeper runs RhKeeperRelay.sellOrRevert = expectRelease + Mailbox.process + openAndSell.
contract RhSolverSellBoxTest is StockRouteBase {
    uint8 constant FAST_LANE = 7;
    RhKeeperRelay relay;
    address relayOwner = makeAddr("relayOwner");
    address op = makeAddr("keeperOperator");
    address solverRh = makeAddr("solverFloat"); // the solver's Robinhood float address: no role anywhere
    bytes32 constant SN_SOLVER = bytes32(uint256(0x0501e7));
    bytes32 constant SN_ORDER = bytes32(uint256(0x03a1b2c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f5061728394a5b6c7d8e9));
    address fastImpl;

    event SolverSold(bytes32 indexed orderHash, bytes32 indexed snOrderId, address indexed payTo, uint256 amountIn, uint256 got, uint256 keeperFee);

    function setUp() public override {
        super.setUp();
        relay = new RhKeeperRelay(route, relayOwner);
        vm.prank(relayOwner);
        relay.setOperator(op, true);
        vm.startPrank(owner);
        route.setKeeper(address(relay), true);
        (, fastImpl) = route.addLane(FAST_LANE, "", type(RhSolverSellBox).creationCode);
        route.setLane(FAST_LANE, true);
        guard.setSaleShare(nvdaRouter, 8_000); // public 20 NVDA, sale reserve 80 NVDA per hour
        vm.stopPrank();
        vm.deal(op, 10 ether);
        nvda.mint(nvdaRouter, 500e18); // collateral locked by earlier buys
        kyber.setRate(1e8); // selling: 1 NVDA = 100 USDG
    }

    /// The route-B SellOrder a fast-lane solver builds for one fill.
    function _fast(uint256 amount, uint256 minOut) internal view returns (SellOrder memory o) {
        o = SellOrder({
            snUser: SN_SOLVER,
            token: address(nvda),
            amount: amount,
            minOut: minOut,
            keeperFee: 0,
            feeBps: 0,
            deadline: uint64(vm.getBlockTimestamp() + 30 minutes),
            lsId: SN_ORDER,
            lsReceiver: solverRh,
            lsAmount: 0,
            lsExpiry: uint64(vm.getBlockTimestamp() + 30 minutes),
            lsAll: false,
            salt: keccak256(abi.encode("fast", amount, vm.getBlockTimestamp())),
            lane: FAST_LANE
        });
    }

    function _burnMsg(address to, uint256 amount) internal returns (bytes memory) {
        return mailbox.messageFrom(SN, SN_NVDA, nvdaRouter, abi.encodePacked(bytes32(uint256(uint160(to))), amount));
    }

    function _route(address box, uint256 amount) internal view returns (bytes memory) {
        return _kyberRoute(address(nvda), address(usdg), amount, box);
    }

    function test_the_lane_is_a_separate_implementation_bound_to_this_route() public view {
        assertEq(route.sellImplOf(FAST_LANE), fastImpl);
        assertTrue(fastImpl != route.SELL_IMPL());
        assertEq(route.buyImplOf(FAST_LANE), route.BUY_IMPL(), "buys of this lane are the standard box");
        assertEq(RhBoxBase(payable(fastImpl)).FACTORY(), address(route));
        assertEq(RhBoxBase(payable(fastImpl)).USDG(), address(usdg));
    }

    function test_fast_sale_settles_through_the_announced_path_and_pays_the_solver() public {
        SellOrder memory o = _fast(30e18, 2_990e6);
        address box = route.sellBoxOf(o);
        bytes memory m = _burnMsg(box, 30e18);
        bytes32 h = route.sellHash(o);
        bytes memory r = _route(box, 30e18);
        vm.expectEmit(true, true, true, true, box);
        emit SolverSold(h, SN_ORDER, solverRh, 30e18, 3_000e6, 0);
        vm.prank(op);
        address b = relay.sellOrRevert("", m, o, KYBER_ID, r, 0);
        assertEq(b, box);
        assertEq(usdg.balanceOf(solverRh), 3_000e6, "all proceeds to the solver's float address");
        assertEq(usdg.balanceOf(feeTo), 0, "no platform fee here: the escrow charged it on Starknet");
        assertEq(depository.count(), 0, "no Layerswap deposit");
        assertEq(guard.availableSale(nvdaRouter), 50e18, "the release drew on the sale reserve");
        assertEq(guard.available(nvdaRouter), 20e18, "the public part was not touched");
        assertEq(RhSellBox(payable(box)).state(), 1);
        assertEq(nvda.balanceOf(box), 0);
        assertEq(usdg.balanceOf(box), 0);
    }

    /// The reason the lane exists: a holder cycling the same shares keeps the PUBLIC part empty for cents; a fast sale
    /// released to the solver's own address would wait, the same sale through its box does not.
    function test_cycling_cannot_starve_a_fast_sale_but_starves_a_release_to_the_solvers_own_address() public {
        _release(SN_NVDA, nvdaRouter, stranger, 20e18); // the cycler's burn takes all the public room
        assertEq(guard.available(nvdaRouter), 0);

        // unannounced: straight to the solver's float address (the spec v2 flow) -> refused, the message waits
        bytes memory direct = _burnMsg(solverRh, 10e18);
        vm.expectRevert(bytes("Mailbox: ISM verification failed"));
        mailbox.process("", direct);

        // announced, to the order's fast box -> released and sold in one transaction
        SellOrder memory o = _fast(10e18, 990e6);
        address box = route.sellBoxOf(o);
        bytes memory m = _burnMsg(box, 10e18);
        vm.prank(op);
        relay.sellOrRevert("", m, o, KYBER_ID, _route(box, 10e18), 0);
        assertEq(usdg.balanceOf(solverRh), 1_000e6);
        assertEq(guard.availableSale(nvdaRouter), 70e18);
    }

    function test_a_failed_sale_uses_no_reserve_and_delivers_nothing() public {
        SellOrder memory o = _fast(30e18, 2_990e6);
        address box = route.sellBoxOf(o);
        bytes memory m = _burnMsg(box, 30e18);
        kyber.setPayBps(9_000); // the market is under the solver's floor
        vm.prank(op);
        vm.expectRevert(abi.encodeWithSelector(RhBoxBase.Slippage.selector, 2_700e6, 2_990e6));
        relay.sellOrRevert("", m, o, KYBER_ID, _route(box, 30e18), 0);
        assertEq(guard.availableSale(nvdaRouter), 80e18);
        assertFalse(mailbox.delivered(keccak256(m)));
        kyber.setPayBps(10_000);
        vm.prank(op);
        relay.sellOrRevert("", m, o, KYBER_ID, _route(box, 30e18), 0);
        assertEq(usdg.balanceOf(solverRh), 3_000e6);
    }

    /// An announced sale may use the reserve plus public room and never more than the two together.
    function test_reserve_plus_public_is_the_ceiling() public {
        SellOrder memory big = _fast(101e18, 1e6);
        address box = route.sellBoxOf(big);
        bytes memory m = _burnMsg(box, 101e18);
        vm.prank(op);
        vm.expectRevert(bytes("Mailbox: ISM verification failed"));
        relay.sellOrRevert("", m, big, KYBER_ID, _route(box, 101e18), 0);

        SellOrder memory all = _fast(100e18, 1e6);
        box = route.sellBoxOf(all);
        m = _burnMsg(box, 100e18);
        vm.prank(op);
        relay.sellOrRevert("", m, all, KYBER_ID, _route(box, 100e18), 0);
        assertEq(guard.availableSale(nvdaRouter), 0);
        assertEq(guard.available(nvdaRouter), 0);
    }

    function test_only_a_keeper_can_run_it_and_the_solver_key_needs_no_role() public {
        SellOrder memory o = _fast(10e18, 990e6);
        address box = route.sellBoxOf(o);
        _release(SN_NVDA, nvdaRouter, box, 10e18); // delivered from public room by anyone
        vm.prank(solverRh);
        vm.expectRevert(RhStockRoute.NotKeeper.selector);
        route.openAndSell(o, KYBER_ID, _route(box, 10e18));
        vm.prank(solverRh);
        vm.expectRevert(RhStockRoute.NotKeeper.selector);
        route.expectRelease(o);
        vm.prank(keeperA); // any route keeper: the proceeds still go to the address committed in the box
        route.openAndSell(o, KYBER_ID, _route(box, 10e18));
        // the box itself only answers to the factory
        Venue memory v = route.venue(KYBER_ID);
        bytes memory r = _route(box, 10e18);
        vm.prank(solverRh);
        vm.expectRevert(RhBoxBase.OnlyFactory.selector);
        RhSolverSellBox(payable(box)).sell(o, v, r, solverRh, address(0));
        assertEq(usdg.balanceOf(solverRh), 1_000e6);
        assertEq(usdg.balanceOf(keeperA), 0);
    }

    function test_keeper_fee_is_capped_and_paid_from_the_proceeds() public {
        SellOrder memory o = _fast(10e18, 990e6);
        o.keeperFee = 250_000;
        address box = route.sellBoxOf(o);
        bytes memory m = _burnMsg(box, 10e18);
        vm.prank(op);
        relay.sellOrRevert("", m, o, KYBER_ID, _route(box, 10e18), 0);
        assertEq(usdg.balanceOf(address(relay)), 250_000);
        assertEq(usdg.balanceOf(solverRh), 1_000e6 - 250_000);

        SellOrder memory bad = _fast(10e18, 990e6);
        bad.keeperFee = 1e6 + 1; // above MAX_KEEPER_FEE
        box = route.sellBoxOf(bad);
        _release(SN_NVDA, nvdaRouter, box, 10e18);
        vm.prank(keeperA);
        vm.expectRevert(RhBoxBase.BadOrder.selector);
        route.openAndSell(bad, KYBER_ID, _route(box, 10e18));
    }

    function test_orders_that_are_not_in_the_lanes_canonical_form_are_refused() public {
        for (uint256 k; k < 5; ++k) {
            SellOrder memory o = _fast(1e18, 1e6);
            o.salt = bytes32(k + 100);
            if (k == 0) o.feeBps = 1;
            if (k == 1) o.lsAmount = 1;
            if (k == 2) o.lsAll = true;
            if (k == 3) o.lsReceiver = address(0);
            if (k == 4) o.token = address(usdg);
            address box = route.sellBoxOf(o);
            if (k == 4) usdg.mint(box, 1e18);
            else nvda.mint(box, 1e18);
            vm.prank(keeperA);
            vm.expectRevert(RhBoxBase.BadOrder.selector);
            route.openAndSell(o, KYBER_ID, _route(box, 1e18));
        }
    }

    function test_sale_happens_once_and_only_while_the_order_is_open() public {
        SellOrder memory o = _fast(10e18, 990e6);
        address box = route.sellBoxOf(o);
        _release(SN_NVDA, nvdaRouter, box, 10e18);
        vm.prank(keeperA);
        route.openAndSell(o, KYBER_ID, _route(box, 10e18));
        nvda.mint(box, 10e18);
        vm.prank(keeperA);
        vm.expectRevert(RhBoxBase.Done.selector);
        route.openAndSell(o, KYBER_ID, _route(box, 10e18));

        SellOrder memory late = _fast(5e18, 490e6);
        late.salt = bytes32(uint256(77));
        box = route.sellBoxOf(late);
        _release(SN_NVDA, nvdaRouter, box, 5e18);
        vm.warp(late.deadline + 1);
        vm.prank(keeperA);
        vm.expectRevert(RhBoxBase.TooLate.selector);
        route.openAndSell(late, KYBER_ID, _route(box, 5e18));
        // ... and then the stock goes back to the solver's Starknet account as S- tokens (the standard box's exit)
        uint256 n0 = mailbox.sentCount();
        vm.prank(keeperA);
        route.returnSell{value: FEE}(late);
        assertEq(mailbox.sentCount(), n0 + 1);
        (address from, bytes32 to, uint256 amount) = _lastWarp();
        assertEq(from, nvdaRouter);
        assertEq(to, SN_SOLVER);
        assertEq(amount, 5e18);
    }

    /// Exactly the released amount is sold; a donation cannot invalidate the route and is not paid to the solver.
    function test_donations_cannot_block_the_sale() public {
        SellOrder memory o = _fast(10e18, 990e6);
        address box = route.sellBoxOf(o);
        nvda.mint(box, 1); // stray stock
        usdg.mint(box, 5e6); // stray dollars
        bytes memory m = _burnMsg(box, 10e18);
        vm.prank(op);
        relay.sellOrRevert("", m, o, KYBER_ID, _route(box, 10e18), 0);
        assertEq(usdg.balanceOf(solverRh), 1_000e6, "only this sale's proceeds");
        assertEq(nvda.balanceOf(box), 1);
        assertEq(usdg.balanceOf(box), 5e6);
    }

    /// The fast lane adds no way to run its code on a standard order's box, and the standard box refuses its orders.
    function test_the_standard_lane_is_untouched() public {
        SellOrder memory o = _fast(10e18, 990e6);
        o.lane = 0;
        address box0 = route.sellBoxOf(o);
        _release(SN_NVDA, nvdaRouter, box0, 10e18);
        bytes memory r0 = _route(box0, 10e18);
        vm.prank(keeperA);
        vm.expectRevert(RhBoxBase.BadOrder.selector); // lsAmount == 0 is not a standard order
        route.openAndSell(o, KYBER_ID, r0);
        o.lane = FAST_LANE;
        address box7 = route.sellBoxOf(o);
        assertTrue(box7 != box0, "another lane, another box address");
        bytes memory r7 = _route(box7, 10e18);
        // the guardian can switch the lane's fills off at once
        vm.prank(guardian);
        route.setLane(FAST_LANE, false);
        vm.prank(keeperA);
        vm.expectRevert(RhStockRoute.LaneOff.selector);
        route.openAndSell(o, KYBER_ID, r7);
        // (an announcement is deliberately still possible with fills off, so a release that is already on its way
        // can land and be returned: second audit H-1. It moves nothing by itself.)
    }

    /// The whole fast round trip on Robinhood: buy and lock through the desk, later sell through the fast box.
    function test_round_trip_with_the_desk() public {
        RhSolverDesk desk = new RhSolverDesk(address(route), KYBER_ID, makeAddr("treasury"));
        usdg.mint(solverRh, 1_000e6);
        vm.deal(solverRh, 1 ether);
        kyber.setRate(PAR);
        uint256 c0 = nvda.balanceOf(nvdaRouter);
        vm.startPrank(solverRh);
        usdg.approve(address(desk), 1_000e6);
        (, uint256 locked) = desk.buyAndLock{value: FEE}(SN_ORDER, address(nvda), 1_000e6, 0, _kyberRoute(address(usdg), address(nvda), 1_000e6, address(desk)), SN_SOLVER);
        vm.stopPrank();
        assertEq(nvda.balanceOf(nvdaRouter) - c0, locked);
        assertEq(guard.availableSale(nvdaRouter), 80e18, "a lock gives no room back");

        kyber.setRate(1e8);
        SellOrder memory o = _fast(locked, 1);
        address box = route.sellBoxOf(o);
        bytes memory m = _burnMsg(box, locked);
        vm.prank(op);
        relay.sellOrRevert("", m, o, KYBER_ID, _route(box, locked), 0);
        assertEq(nvda.balanceOf(nvdaRouter), c0, "collateral is back where it was");
        assertEq(guard.availableSale(nvdaRouter), 80e18 - locked);
        assertEq(usdg.balanceOf(solverRh), locked / 1e10);
    }
}
