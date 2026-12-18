// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {StockRouteBase} from "./StockRouteBase.sol";
import {MockIsm} from "./StockRouteMocks.sol";
import {RhStockRoute} from "../../src/stockroute/RhStockRoute.sol";
import {RhBoxBase} from "../../src/stockroute/RhBoxBase.sol";
import {RhBuyBox} from "../../src/stockroute/RhBuyBox.sol";
import {RhSellBox} from "../../src/stockroute/RhSellBox.sol";
import {RhKeeperRelay} from "../../src/stockroute/RhKeeperRelay.sol";
import {SStockGuardIsm} from "../../src/stockroute/SStockGuardIsm.sol";
import {
    BuyOrder,
    SellOrder,
    Venue,
    VENUE_KYBER,
    KIND_BUY,
    KIND_SELL,
    KIND_HOME,
    ACTION_PAY_TO_EVM,
    ACTION_LAYERSWAP,
    IHypCollateral
} from "../../src/stockroute/lib/Types.sol";

/// Regression tests for the fixes of the 2026-12-11 audits (docs/audit/STOCKS_AUDIT_EVM.md, STOCKS_AUDIT_STARKNET.md).
/// The M-1, M-2 and L-1 tests start from the auditors' proofs (scratch AuditEvm.t.sol): same steps, the outcome the
/// fix must produce. Each one fails on the contracts as audited.
contract StockRouteAuditFixTest is StockRouteBase {
    address attacker = makeAddr("attacker");
    address victimBox = makeAddr("victimEoa");
    bytes32 constant ATTACKER_SN = bytes32(uint256(0xA77));

    function setUp() public override {
        super.setUp();
        vm.deal(attacker, 10 ether);
    }

    function _rescueBody(uint8 kind, bytes memory order, uint8 action, address payTo, uint64 seq) internal pure returns (bytes memory) {
        return abi.encode(kind, order, action, payTo, bytes32(0), address(0), uint256(0), uint64(0), seq);
    }

    function _noKeeperAtAll() internal {
        vm.prank(guardian);
        route.setKeeper(keeperA, false);
        assertEq(route.keepers().length, 0);
    }

    // ═════════════ Starknet H1: exits are keeper-only for EXIT_GRACE, then open to anyone ═════════════

    /// A stranger cannot push a buy box's USDG into the Robinhood -> Starknet lane while the keeper is holding back.
    function test_H1_refund_is_keeper_only_during_the_grace_then_anyone() public {
        BuyOrder memory o = _buyOrder(49e6);
        address box = route.buyBoxOf(o);
        _fund(box, 50e6);
        vm.warp(o.deadline + 1);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(RhStockRoute.GraceKeeperOnly.selector, uint256(o.deadline) + GRACE));
        route.refundBuy{value: FEE}(o);
        vm.warp(uint256(o.deadline) + GRACE); // the last keeper-only second
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(RhStockRoute.GraceKeeperOnly.selector, uint256(o.deadline) + GRACE));
        route.refundBuy{value: FEE}(o);
        assertEq(usdg.balanceOf(box), 50e6, "nothing moved");
        // the user asks for a rescue inside the grace: even the keeper is stopped now
        mailbox.inbound(SN, USER, address(route), _rescueBody(KIND_BUY, abi.encode(o), ACTION_PAY_TO_EVM, makeAddr("mine"), 1));
        vm.prank(keeperA);
        vm.expectRevert(RhStockRoute.RescuePending.selector);
        route.refundBuy{value: FEE}(o);
    }

    function test_H1_keeper_refunds_inside_the_grace() public {
        BuyOrder memory o = _buyOrder(49e6);
        _fund(route.buyBoxOf(o), 50e6);
        vm.warp(o.deadline + 1);
        vm.prank(keeperA);
        route.refundBuy{value: FEE}(o);
        (, bytes32 to, uint256 amount) = _lastWarp();
        assertEq(to, USER);
        assertEq(amount, 50e6 - o.keeperFee);
    }

    function test_H1_return_and_sweeps_are_keeper_only_during_the_grace() public {
        nvda.mint(nvdaRouter, 10e18);
        SellOrder memory o = _sellOrder(1e18, 99e6, 98e6);
        address box = route.sellBoxOf(o);
        _release(SN_NVDA, nvdaRouter, box, 1e18);
        vm.warp(o.deadline + 1);
        bytes memory err = abi.encodeWithSelector(RhStockRoute.GraceKeeperOnly.selector, uint256(o.deadline) + GRACE);
        vm.prank(stranger);
        vm.expectRevert(err);
        route.returnSell{value: FEE}(o);
        vm.prank(keeperA);
        route.returnSell{value: FEE}(o);
        // a late donation: sweeping it is keeper-only too until the grace ends
        nvda.mint(box, 1e18);
        vm.prank(stranger);
        vm.expectRevert(err);
        route.sweepSell{value: FEE}(o, address(nvda));
        // the same for a buy box that was refunded and then got its money late
        BuyOrder memory b = _buyOrder(49e6);
        b.deadline = o.deadline;
        address bbox = route.buyBoxOf(b);
        _fund(bbox, 50e6);
        vm.prank(keeperA);
        route.refundBuy{value: FEE}(b);
        _fund(bbox, 50e6);
        vm.prank(stranger);
        vm.expectRevert(err);
        route.sweepBuy{value: FEE}(b, address(usdg));
        vm.warp(uint256(o.deadline) + GRACE + 1);
        vm.startPrank(stranger);
        route.sweepSell{value: FEE}(o, address(nvda));
        route.sweepBuy{value: FEE}(b, address(usdg));
        vm.stopPrank();
        assertEq(nvda.balanceOf(box) + usdg.balanceOf(bbox), 0);
    }

    /// The sell clock is the earlier of the deadline and the Layerswap expiry (the sale is dead after either).
    function test_H1_sell_grace_runs_from_the_layerswap_expiry_when_that_comes_first() public {
        nvda.mint(nvdaRouter, 10e18);
        SellOrder memory o = _sellOrder(1e18, 99e6, 98e6);
        o.deadline = uint64(vm.getBlockTimestamp() + 10 hours);
        o.lsExpiry = uint64(vm.getBlockTimestamp() + 5 hours);
        _release(SN_NVDA, nvdaRouter, route.sellBoxOf(o), 1e18);
        vm.warp(uint256(o.lsExpiry) + GRACE);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(RhStockRoute.GraceKeeperOnly.selector, uint256(o.lsExpiry) + GRACE));
        route.returnSell{value: FEE}(o);
        vm.warp(uint256(o.lsExpiry) + GRACE + 1);
        vm.prank(stranger);
        route.returnSell{value: FEE}(o);
    }

    /// A home box has no deadline: a public notice is its clock, and only what the notice covered can go.
    function test_H1_home_flush_needs_a_keeper_or_a_notice_that_waited_the_grace() public {
        address home = route.homeBoxOf(USER);
        usdg.mint(home, 30e6);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(RhStockRoute.GraceKeeperOnly.selector, uint256(GRACE)));
        route.flushHome{value: FEE}(USER, address(usdg)); // no notice at all
        vm.prank(stranger);
        route.noteHome(USER, address(usdg));
        uint256 t0 = vm.getBlockTimestamp();
        vm.prank(attacker);
        vm.expectRevert(RhStockRoute.NoticePending.selector);
        route.noteHome(USER, address(usdg)); // nobody can restart the clock
        vm.warp(t0 + GRACE);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(RhStockRoute.GraceKeeperOnly.selector, t0 + GRACE));
        route.flushHome{value: FEE}(USER, address(usdg));
        usdg.mint(home, 70e6); // a second refund lands one second before the first may go
        vm.warp(t0 + GRACE + 1);
        vm.prank(stranger);
        route.flushHome{value: FEE}(USER, address(usdg));
        (, bytes32 to, uint256 amount) = _lastWarp();
        assertEq(to, USER);
        assertEq(amount, 30e6, "only what the notice covered");
        assertEq(usdg.balanceOf(home), 70e6, "the later arrival waits");
        (uint64 since, uint192 noted) = route.homeNotice(home, address(usdg));
        assertEq(since, t0 + GRACE + 1, "and was put on notice by the same call");
        assertEq(noted, 70e6);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(RhStockRoute.GraceKeeperOnly.selector, t0 + 2 * uint256(GRACE) + 1));
        route.flushHome{value: FEE}(USER, address(usdg));
        vm.warp(t0 + 2 * uint256(GRACE) + 2);
        vm.prank(stranger);
        route.flushHome{value: FEE}(USER, address(usdg));
        assertEq(usdg.balanceOf(home), 0);
        (since,) = route.homeNotice(home, address(usdg));
        assertEq(since, 0);
    }

    function test_H1_keeper_flushes_home_at_once_and_clears_the_notice() public {
        address home = route.homeBoxOf(USER);
        usdg.mint(home, 30e6);
        route.noteHome(USER, address(usdg));
        vm.prank(keeperA);
        route.flushHome{value: FEE}(USER, address(usdg));
        assertEq(usdg.balanceOf(home), 0);
        (uint64 since,) = route.homeNotice(home, address(usdg));
        assertEq(since, 0, "a stale notice must not let a later refund skip the grace");
        vm.expectRevert(RhStockRoute.Nothing.selector);
        route.noteHome(USER, address(usdg)); // nothing there, nothing to note
    }

    /// A notice must not outlive the balance it covered: after a rescue emptied the box, a later refund waits again.
    function test_H1_a_rescue_clears_the_home_notice() public {
        address home = route.homeBoxOf(USER);
        usdg.mint(home, 30e6);
        route.noteHome(USER, address(usdg));
        address mine = makeAddr("mine");
        mailbox.inbound(SN, USER, address(route), _rescueBody(KIND_HOME, abi.encode(USER), ACTION_PAY_TO_EVM, mine, 1));
        vm.warp(vm.getBlockTimestamp() + route.RESCUE_DELAY_EVM());
        route.executeRescue(KIND_HOME, abi.encode(USER), new address[](0));
        assertEq(usdg.balanceOf(mine), 30e6);
        vm.warp(vm.getBlockTimestamp() + route.RESCUE_WINDOW() + GRACE + 1); // the old notice would be long mature
        usdg.mint(home, 40e6);
        vm.prank(stranger);
        vm.expectRevert(); // GraceKeeperOnly: there is no notice any more
        route.flushHome{value: FEE}(USER, address(usdg));
    }

    /// "No state where funds are stuck for ever": with NO keeper left, every kind of box still empties to its user once
    /// the grace has passed, and a rescue the user never executed stops blocking when its window ends.
    function test_H1_no_keeper_no_problem_every_box_exits_after_the_grace() public {
        nvda.mint(nvdaRouter, 10e18);
        BuyOrder memory b = _buyOrder(49e6);
        SellOrder memory s = _sellOrder(1e18, 99e6, 98e6);
        address bbox = route.buyBoxOf(b);
        address sbox = route.sellBoxOf(s);
        address home = route.homeBoxOf(USER);
        _fund(bbox, 50e6);
        _release(SN_NVDA, nvdaRouter, sbox, 1e18);
        usdg.mint(home, 30e6);
        route.noteHome(USER, address(usdg));
        // worst case on top: a rescue request for the buy box that is never executed and never vetoed
        mailbox.inbound(SN, USER, address(route), _rescueBody(KIND_BUY, abi.encode(b), ACTION_PAY_TO_EVM, makeAddr("mine"), 1));
        (,,,,,,, uint64 nb,) = route.rescueOf(bbox);
        _noKeeperAtAll();
        vm.prank(guardian);
        route.setLane(0, false); // and fills switched off
        vm.prank(pauser);
        guard.pause(uint64(vm.getBlockTimestamp() + 3 days)); // and releases paused: none of it stops an exit

        vm.warp(uint256(b.deadline) + GRACE + 1);
        vm.startPrank(stranger);
        route.returnSell{value: FEE}(s);
        route.flushHome{value: FEE}(USER, address(usdg));
        vm.expectRevert(RhStockRoute.RescuePending.selector);
        route.refundBuy{value: FEE}(b);
        vm.warp(uint256(nb) + route.RESCUE_WINDOW() + 1); // the latest a box can stay closed to strangers
        route.refundBuy{value: FEE}(b);
        vm.stopPrank();
        assertEq(usdg.balanceOf(bbox) + nvda.balanceOf(sbox) + usdg.balanceOf(home), 0, "all three boxes are empty");
        assertEq(usdg.balanceOf(stranger), b.keeperFee, "the refund paid the stranger the keeper fee");
    }

    /// The same as a property: whatever the grace and the delays chosen at deploy, and whenever the money lands, a
    /// stranger can send a buy box home no later than max(deadline + EXIT_GRACE, last rescue + delay + window) + 1.
    function testFuzz_H1_a_buy_box_can_always_be_sent_home(uint64 grace, uint64 delayEvm, uint32 fundAfter, bool rescue, bool veto) public {
        RhStockRoute.Config memory c = _config(100);
        c.exitGrace = uint64(bound(grace, route.MIN_EXIT_GRACE(), route.MAX_EXIT_GRACE()));
        c.rescueDelayEvm = uint64(bound(delayEvm, c.rescueDelay, route.MAX_RESCUE_DELAY_EVM()));
        RhStockRoute r2 = new RhStockRoute(c);
        vm.prank(owner);
        r2.deployRoute(address(usdg), SN_USDG, collateralCode, address(0), 10_000e6, 1 hours);
        BuyOrder memory o = _buyOrder(49e6);
        address box = r2.buyBoxOf(o);
        uint256 latest = uint256(o.deadline) + c.exitGrace;
        vm.warp(vm.getBlockTimestamp() + bound(fundAfter, 0, 40 days));
        _fund(box, 50e6);
        if (rescue) {
            mailbox.inbound(SN, USER, address(r2), _rescueBody(KIND_BUY, abi.encode(o), ACTION_PAY_TO_EVM, makeAddr("mine"), 1));
            if (veto) {
                vm.prank(guardian);
                r2.vetoRescue(box);
            } else {
                uint256 end = vm.getBlockTimestamp() + c.rescueDelayEvm + r2.RESCUE_WINDOW();
                if (end > latest) latest = end;
            }
        }
        if (vm.getBlockTimestamp() < latest) vm.warp(latest);
        vm.warp(vm.getBlockTimestamp() + 1);
        vm.prank(stranger);
        r2.refundBuy{value: FEE}(o); // no keeper was ever set on r2
        assertEq(usdg.balanceOf(box), 0);
    }

    function test_H1_grace_bounds_are_enforced_at_deploy() public {
        RhStockRoute.Config memory c = _config(100);
        c.exitGrace = 1 hours - 1;
        vm.expectRevert(RhStockRoute.BadConfig.selector);
        new RhStockRoute(c);
        c.exitGrace = 7 days + 1;
        vm.expectRevert(RhStockRoute.BadConfig.selector);
        new RhStockRoute(c);
    }

    // ═════════════ EVM M-2: exits that paid the caller nothing ═════════════

    /// Auditor's proof (a), fixed: one donated micro-USDG can no longer make an empty buy box final, so the paid
    /// refund is still there when the user's money lands.
    function test_M2_dust_refund_reverts_and_does_not_finalise_the_box() public {
        BuyOrder memory o = _buyOrder(49e6);
        address box = route.buyBoxOf(o);
        vm.warp(uint256(o.deadline) + GRACE + 1); // Layerswap is late; the grace is over, so a stranger may call
        usdg.mint(stranger, 1);
        vm.startPrank(stranger);
        usdg.transfer(box, 1);
        vm.expectRevert(RhBoxBase.Nothing.selector);
        route.refundBuy(o);
        vm.stopPrank();
        // exactly the keeper fee is still nothing to bridge
        _fund(box, o.keeperFee - 1);
        vm.prank(stranger);
        vm.expectRevert(RhBoxBase.Nothing.selector);
        route.refundBuy{value: FEE}(o);

        _fund(box, 50e6); // the user's real USDG lands
        uint256 eth0 = keeperA.balance;
        vm.prank(keeperA);
        route.refundBuy{value: FEE}(o);
        assertEq(RhBuyBox(payable(box)).state(), 2);
        assertEq(usdg.balanceOf(keeperA), o.keeperFee, "the keeper is paid for the exit it fronted");
        assertEq(eth0 - keeperA.balance, FEE);
        (, bytes32 to, uint256 amount) = _lastWarp();
        assertEq(to, USER);
        assertEq(amount, 50e6 + o.keeperFee - o.keeperFee, "everything but one keeper fee went home (incl. the dust)");
    }

    /// Every bridged USDG exit pays whoever fronts its Hyperlane fee: a late arrival swept from a final box too.
    function test_M2_usdg_sweeps_pay_the_keeper_fee_and_stock_sweeps_do_not() public {
        BuyOrder memory o = _buyOrder(49e6);
        address box = route.buyBoxOf(o);
        _fund(box, 50e6);
        vm.warp(o.deadline + 1);
        vm.startPrank(keeperA);
        route.refundBuy{value: FEE}(o);
        _fund(box, 20e6); // a second, late Layerswap delivery
        route.sweepBuy{value: FEE}(o, address(usdg));
        (, bytes32 to, uint256 amount) = _lastWarp();
        assertEq(to, USER);
        assertEq(amount, 20e6 - o.keeperFee);
        assertEq(usdg.balanceOf(keeperA), 2 * o.keeperFee);
        // no more than the fee in the box: nothing to bridge, nothing to earn, the dust stays (a rescue can take it)
        _fund(box, o.keeperFee);
        vm.expectRevert(RhBoxBase.Nothing.selector);
        route.sweepBuy{value: FEE}(o, address(usdg));
        // stock: all of it to the user, no fee
        nvda.mint(box, 3e18);
        route.sweepBuy{value: FEE}(o, address(nvda));
        (, to, amount) = _lastWarp();
        assertEq(amount, 3e18);
        vm.stopPrank();
        assertEq(usdg.balanceOf(keeperA), 2 * o.keeperFee);
    }

    function test_M2_sell_box_usdg_sweep_pays_the_keeper_fee() public {
        nvda.mint(nvdaRouter, 10e18);
        SellOrder memory o = _sellOrder(1e18, 99e6, 98e6);
        address box = route.sellBoxOf(o);
        _release(SN_NVDA, nvdaRouter, box, 1e18);
        vm.warp(o.deadline + 1);
        vm.startPrank(keeperA);
        route.returnSell{value: FEE}(o);
        usdg.mint(box, 5e6);
        route.sweepSell{value: FEE}(o, address(usdg));
        vm.stopPrank();
        (, bytes32 to, uint256 amount) = _lastWarp();
        assertEq(to, USER);
        assertEq(amount, 5e6 - o.keeperFee);
        assertEq(usdg.balanceOf(keeperA), o.keeperFee);
    }

    /// Auditor's proof (b), contract side: nothing makes the keeper pay for a sale burned too late. Inside the grace
    /// it alone may return it (its choice); after the grace the seller's side does it, at its own cost.
    function test_M2_a_late_burn_never_has_to_cost_the_keeper() public {
        nvda.mint(nvdaRouter, 50e18);
        SellOrder memory o = _sellOrder(50e18, 4_900e6, 4_890e6);
        address box = route.sellBoxOf(o);
        vm.warp(o.deadline + 1);
        _release(SN_NVDA, nvdaRouter, box, 50e18);
        uint256 eth0 = keeperA.balance;
        vm.warp(uint256(o.deadline) + GRACE + 1);
        vm.prank(attacker);
        route.returnSell{value: FEE}(o); // the seller (or anyone) pays the Hyperlane fee
        (, bytes32 to, uint256 amount) = _lastWarp();
        assertEq(to, USER);
        assertEq(amount, 50e18);
        assertEq(keeperA.balance, eth0, "the keeper spent nothing");
    }

    // ═════════════ EVM M-1 / Starknet M1: one holder cycling the same stock ═════════════

    function _reserve80() internal {
        vm.prank(owner);
        guard.setSaleShare(nvdaRouter, 8_000);
        assertEq(guard.available(nvdaRouter), 20e18);
        assertEq(guard.availableSale(nvdaRouter), 80e18);
        assertEq(guard.capacityOf(nvdaRouter), 100e18, "the cap is the same number");
    }

    function _announce(SellOrder memory o) internal {
        vm.prank(keeperA);
        route.expectRelease(o);
    }

    /// Auditor's proof, fixed. The attacker cycles the same shares five times and keeps the PUBLIC room at zero, as
    /// before. A sale the keeper announced is released every lap all the same: it draws on the reserve the attacker
    /// cannot touch. Locking the stock again still gives no room back (see "Fix status" M-1 for why it must not).
    function test_M1_cycling_the_same_stock_no_longer_starves_announced_sales() public {
        _reserve80();
        nvda.mint(attacker, 20e18);
        vm.startPrank(attacker);
        nvda.approve(nvdaRouter, type(uint256).max);
        IHypCollateral(nvdaRouter).transferRemote{value: FEE}(SN, ATTACKER_SN, 20e18);
        vm.stopPrank();
        nvda.mint(nvdaRouter, 100e18); // honest holders' collateral

        uint256 sold;
        for (uint256 lap; lap < 5; ++lap) {
            _release(SN_NVDA, nvdaRouter, attacker, 20e18); // the attacker's burn takes all the public room
            assertEq(guard.available(nvdaRouter), 0);
            // an honest seller's 10-share sale, announced by the keeper: released and sold
            SellOrder memory o = _sellOrder(10e18, 990e6, 980e6);
            o.salt = bytes32(lap + 1);
            address box = route.sellBoxOf(o);
            _announce(o);
            _release(SN_NVDA, nvdaRouter, box, 10e18);
            vm.prank(keeperA);
            route.openAndSell(o, KYBER_ID, _kyberRoute(address(nvda), address(usdg), 10e18, box));
            sold += 10e18;
            // a release nobody announced (the attacker's second address) is still refused: public room only
            bytes memory m = mailbox.messageFrom(SN, SN_NVDA, nvdaRouter, abi.encodePacked(bytes32(uint256(uint160(victimBox))), uint256(1e18)));
            vm.expectRevert(bytes("Mailbox: ISM verification failed"));
            mailbox.process("", m);
            // the attacker locks the same shares again: no room comes back
            vm.prank(attacker);
            IHypCollateral(nvdaRouter).transferRemote{value: FEE}(SN, ATTACKER_SN, 20e18);
            assertEq(guard.available(nvdaRouter), 0, "re-locking does not refill");
            vm.warp(vm.getBlockTimestamp() + 1 hours);
        }
        assertEq(sold, 50e18, "five honest sales in the five hours the attacker 'froze' the ticker");
    }

    /// The reserve is not a second way in for the attacker: without a keeper's announcement its releases see public
    /// room only, and an announcement is for one box and one amount. Round 2 H-1 (behaviour changed on purpose): an
    /// announcement no longer dies with the order's deadline, and a dead order can still be announced.
    function test_M1_the_sale_reserve_only_answers_to_a_keepers_announcement_of_a_live_order() public {
        _reserve80();
        nvda.mint(nvdaRouter, 200e18);
        SellOrder memory o = _sellOrder(30e18, 1e6, 1e6);
        address box = route.sellBoxOf(o);
        // not a keeper; not the factory
        vm.prank(attacker);
        vm.expectRevert(RhStockRoute.NotKeeper.selector);
        route.expectRelease(o);
        vm.prank(attacker);
        vm.expectRevert(SStockGuardIsm.Unauthorized.selector);
        guard.expect(nvdaRouter, box, 30e18);
        // unannounced, 30 > 20 public: refused
        bytes memory m = mailbox.messageFrom(SN, SN_NVDA, nvdaRouter, abi.encodePacked(bytes32(uint256(uint160(box))), uint256(30e18)));
        vm.expectRevert(bytes("Mailbox: ISM verification failed"));
        mailbox.process("", m);
        // announced: goes through on the reserve, once
        _announce(o);
        mailbox.process("", m);
        assertEq(guard.availableSale(nvdaRouter), 50e18);
        assertEq(guard.available(nvdaRouter), 20e18, "public room untouched");
        bytes memory again = mailbox.messageFrom(SN, SN_NVDA, nvdaRouter, abi.encodePacked(bytes32(uint256(uint160(box))), uint256(30e18)));
        vm.expectRevert(bytes("Mailbox: ISM verification failed"));
        mailbox.process("", again); // the announcement was used up
        // another amount to the same box is not the announced release
        SellOrder memory o2 = _sellOrder(30e18, 1e6, 1e6);
        o2.salt = bytes32(uint256(2));
        _announce(o2);
        bytes memory other = mailbox.messageFrom(SN, SN_NVDA, nvdaRouter, abi.encodePacked(bytes32(uint256(uint160(route.sellBoxOf(o2)))), uint256(31e18)));
        vm.expectRevert(bytes("Mailbox: ISM verification failed"));
        mailbox.process("", other);
        // round 2 H-1: an announcement outlives the order's deadline, so a late release is not stranded above the
        // public part (it can only go back to its user from the box)
        vm.warp(o2.deadline + 1);
        bytes memory late = mailbox.messageFrom(SN, SN_NVDA, nvdaRouter, abi.encodePacked(bytes32(uint256(uint160(route.sellBoxOf(o2)))), uint256(30e18)));
        mailbox.process("", late);
        assertEq(nvda.balanceOf(route.sellBoxOf(o2)), 30e18);
        // and a dead order can still be announced (by a keeper only)
        SellOrder memory o3 = _sellOrder(30e18, 1e6, 1e6);
        o3.salt = bytes32(uint256(3));
        o3.deadline = uint64(vm.getBlockTimestamp() - 1);
        vm.prank(attacker);
        vm.expectRevert(RhStockRoute.NotKeeper.selector);
        route.expectRelease(o3);
        vm.prank(keeperA);
        route.expectRelease(o3);
    }

    /// An announced release larger than what is left of the reserve takes the rest from the public room.
    function test_M1_an_announced_sale_may_use_reserve_plus_public_room_and_never_more() public {
        _reserve80();
        nvda.mint(nvdaRouter, 300e18);
        SellOrder memory o = _sellOrder(95e18, 1e6, 1e6);
        _announce(o);
        _release(SN_NVDA, nvdaRouter, route.sellBoxOf(o), 95e18);
        assertEq(guard.availableSale(nvdaRouter), 0);
        assertEq(guard.available(nvdaRouter), 5e18);
        SellOrder memory o2 = _sellOrder(6e18, 1e6, 1e6);
        o2.salt = bytes32(uint256(2));
        _announce(o2);
        bytes memory m = mailbox.messageFrom(SN, SN_NVDA, nvdaRouter, abi.encodePacked(bytes32(uint256(uint160(route.sellBoxOf(o2)))), uint256(6e18)));
        vm.expectRevert(bytes("Mailbox: ISM verification failed"));
        mailbox.process("", m); // 6 > 0 + 5: the route's cap holds for announced sales too
    }

    /// THE BOUND THAT MATTERS (an unbacked S- mint, or a forged release, draining collateral): whatever is announced,
    /// re-locked, re-split or cycled, what leaves a router in any stretch of time is at most one capacity plus the
    /// linear refill for that time. Exactly the bound of the single bucket it replaces, with or without a reserve.
    function testFuzz_M1_total_outflow_bound_is_unchanged_by_the_reserve(uint256 seed, uint16 share) public {
        share = uint16(bound(share, 0, 10_000));
        vm.prank(owner);
        guard.setSaleShare(nvdaRouter, share);
        nvda.mint(nvdaRouter, 100_000e18);
        nvda.mint(attacker, 1_000e18);
        vm.prank(attacker);
        nvda.approve(nvdaRouter, type(uint256).max);
        uint256 t0 = vm.getBlockTimestamp();
        uint256 out;
        for (uint256 i; i < 40; ++i) {
            seed = uint256(keccak256(abi.encode(seed, i)));
            uint256 amount = bound(seed >> 8, 1, 60e18);
            uint256 kind = seed % 5;
            if (kind == 0) {
                vm.warp(vm.getBlockTimestamp() + bound(seed >> 40, 1, 50 minutes));
            } else if (kind == 1) {
                // the attacker locks stock again (net-flow credit would hand room back here; nothing may)
                uint256 lock = bound(amount, 1, nvda.balanceOf(attacker));
                vm.prank(attacker);
                IHypCollateral(nvdaRouter).transferRemote{value: FEE}(SN, ATTACKER_SN, lock);
            } else if (kind == 2) {
                vm.prank(owner);
                guard.setSaleShare(nvdaRouter, uint16(seed >> 60) % 10_001); // re-splitting never adds room
            } else {
                address to = attacker;
                if (kind == 3) {
                    SellOrder memory o = _sellOrder(amount, 1e6, 1e6);
                    o.salt = bytes32(i + 1);
                    to = route.sellBoxOf(o);
                    _announce(o);
                }
                bytes memory m = mailbox.messageFrom(SN, SN_NVDA, nvdaRouter, abi.encodePacked(bytes32(uint256(uint160(to))), amount));
                try mailbox.process("", m) {
                    out += amount;
                } catch {}
            }
            uint256 elapsed = vm.getBlockTimestamp() - t0;
            assertLe(out, 100e18 + elapsed * 100e18 / 1 hours, "more left the router than one bucket ever allowed");
            assertLe(guard.available(nvdaRouter) + guard.availableSale(nvdaRouter), 100e18, "room above the capacity");
            assertEq(guard.capacityOf(nvdaRouter), 100e18);
        }
    }

    function test_M1_sale_share_is_owner_only_bounded_and_never_adds_room() public {
        vm.prank(guardian);
        vm.expectRevert(SStockGuardIsm.Unauthorized.selector);
        guard.setSaleShare(nvdaRouter, 5_000);
        vm.prank(owner);
        vm.expectRevert(SStockGuardIsm.BadConfig.selector);
        guard.setSaleShare(nvdaRouter, 10_001);
        nvda.mint(nvdaRouter, 100e18);
        _release(SN_NVDA, nvdaRouter, attacker, 100e18); // drained
        vm.startPrank(owner);
        guard.setSaleShare(nvdaRouter, 8_000);
        guard.setSaleShare(nvdaRouter, 0);
        guard.setSaleShare(nvdaRouter, 10_000);
        vm.stopPrank();
        assertEq(guard.available(nvdaRouter) + guard.availableSale(nvdaRouter), 0, "flipping the share made no room");
        // tighten and loosen keep working on the ONE capacity and keep the share
        vm.prank(guardian);
        guard.tighten(nvdaRouter, 40e18);
        assertEq(guard.capacityOf(nvdaRouter), 40e18);
        (uint128 saleCap,,,) = guard.saleBucket(nvdaRouter);
        assertEq(saleCap, 40e18);
        vm.prank(guardian);
        vm.expectRevert(SStockGuardIsm.NotTighter.selector);
        guard.tighten(nvdaRouter, 41e18);
        vm.prank(owner);
        guard.queueLoosen(nvdaRouter, 200e18, 2 hours);
        vm.warp(vm.getBlockTimestamp() + 2 days);
        guard.applyLoosen(nvdaRouter);
        assertEq(guard.capacityOf(nvdaRouter), 200e18);
        assertLe(guard.available(nvdaRouter) + guard.availableSale(nvdaRouter), 40e18, "a loosen adds capacity, not instant room");
    }

    /// The keeper's default path: release + sale in one transaction or neither. A sale that fails leaves the reserve
    /// (and the stock) exactly where it was, so only real sales ever use it.
    function test_M1_relay_sellOrRevert_uses_the_reserve_only_for_a_sale_that_happened() public {
        _reserve80();
        nvda.mint(nvdaRouter, 100e18);
        RhKeeperRelay relay = new RhKeeperRelay(route, owner);
        vm.startPrank(owner);
        relay.setOperator(keeperA, true);
        route.setKeeper(address(relay), true);
        vm.stopPrank();
        SellOrder memory o = _sellOrder(30e18, 2_990e6, 2_980e6);
        address box = route.sellBoxOf(o);
        bytes memory m = mailbox.messageFrom(SN, SN_NVDA, nvdaRouter, abi.encodePacked(bytes32(uint256(uint160(box))), uint256(30e18)));
        kyber.setRate(1e8); // selling: 1 NVDA = 100 USDG
        kyber.setPayBps(9_000); // the market is 10% under the floor
        vm.prank(keeperA);
        vm.expectRevert();
        relay.sellOrRevert("", m, o, KYBER_ID, _kyberRoute(address(nvda), address(usdg), 30e18, box), 0);
        assertEq(guard.availableSale(nvdaRouter), 80e18, "the failed sale used no reserve");
        assertFalse(mailbox.delivered(keccak256(m)));
        kyber.setPayBps(10_000);
        vm.prank(keeperA);
        relay.sellOrRevert("", m, o, KYBER_ID, _kyberRoute(address(nvda), address(usdg), 30e18, box), 0);
        assertEq(guard.availableSale(nvdaRouter), 50e18);
        assertEq(guard.available(nvdaRouter), 20e18);
        assertEq(RhSellBox(payable(box)).state(), 1);
    }

    // ═════════════ EVM L-1: a forged rescue request ═════════════

    function _routeWithEvmDelay(uint64 d) internal returns (RhStockRoute r2) {
        RhStockRoute.Config memory c = _config(100);
        c.rescueDelayEvm = d;
        r2 = new RhStockRoute(c);
        vm.startPrank(owner);
        r2.deployRoute(address(usdg), SN_USDG, collateralCode, address(0), 10_000e6, 1 hours);
        r2.setKeeper(keeperA, true);
        vm.stopPrank();
    }

    /// Auditor's proof, fixed twice over: the forged PAY_TO_EVM request cannot run after 2 h any more (12 h here, the
    /// deploy kit's value), and the watchdog's own key (the guard's pauser) can veto it; the money then goes home.
    function test_L1_forged_pay_to_evm_rescue_waits_longer_and_the_watchdog_key_can_veto_it() public {
        RhStockRoute r2 = _routeWithEvmDelay(12 hours);
        BuyOrder memory o = _buyOrder(4_990e6);
        address box = r2.buyBoxOf(o);
        mailbox.inbound(SN, USER, address(r2), _rescueBody(KIND_BUY, abi.encode(o), ACTION_PAY_TO_EVM, attacker, 1));
        (,,,,,,, uint64 nb,) = r2.rescueOf(box);
        assertEq(nb, vm.getBlockTimestamp() + 12 hours);
        _fund(box, 5_000e6);
        vm.warp(o.deadline + 2 hours + 1); // where the audited contract paid the forger
        vm.prank(attacker);
        vm.expectRevert(RhStockRoute.TooEarly.selector);
        r2.executeRescue(KIND_BUY, abi.encode(o), new address[](0));
        vm.prank(stranger);
        vm.expectRevert(RhStockRoute.Unauthorized.selector);
        r2.vetoRescue(box);
        vm.prank(pauser); // the watchdog found no such dispatch on Starknet
        r2.vetoRescue(box);
        vm.prank(attacker);
        vm.expectRevert(RhStockRoute.Vetoed.selector);
        r2.executeRescue(KIND_BUY, abi.encode(o), new address[](0));
        vm.prank(keeperA);
        r2.refundBuy{value: FEE}(o);
        (, bytes32 to, uint256 amount) = _lastWarp();
        assertEq(to, USER);
        assertEq(amount, 5_000e6 - o.keeperFee);
        assertEq(usdg.balanceOf(attacker), 0);
    }

    /// A Layerswap rescue keeps the short delay (it has to beat Layerswap's own expiry, and one deposit is capped).
    function test_L1_layerswap_rescue_keeps_the_short_delay_and_bounds_are_enforced() public {
        RhStockRoute r2 = _routeWithEvmDelay(12 hours);
        BuyOrder memory o = _buyOrder(49e6);
        bytes memory body = abi.encode(
            KIND_BUY, abi.encode(o), ACTION_LAYERSWAP, address(0), keccak256("ls"), lsReceiver, uint256(40e6),
            uint64(vm.getBlockTimestamp() + 5 hours), uint64(1)
        );
        mailbox.inbound(SN, USER, address(r2), body);
        (,,,,,,, uint64 nb,) = r2.rescueOf(r2.buyBoxOf(o));
        assertEq(nb, vm.getBlockTimestamp() + 2 hours);
        RhStockRoute.Config memory c = _config(100);
        c.rescueDelayEvm = c.rescueDelay - 1;
        vm.expectRevert(RhStockRoute.BadConfig.selector);
        new RhStockRoute(c);
        c.rescueDelayEvm = 3 days + 1;
        vm.expectRevert(RhStockRoute.BadConfig.selector);
        new RhStockRoute(c);
    }

    function test_L1_a_revoked_pauser_can_no_longer_veto() public {
        BuyOrder memory o = _buyOrder(49e6);
        address box = route.buyBoxOf(o);
        mailbox.inbound(SN, USER, address(route), _rescueBody(KIND_BUY, abi.encode(o), ACTION_PAY_TO_EVM, makeAddr("mine"), 1));
        vm.prank(guardian);
        guard.setPauser(address(0));
        vm.prank(pauser);
        vm.expectRevert(RhStockRoute.Unauthorized.selector);
        route.vetoRescue(box);
    }

    // ═════════════ EVM L-3 / L-2: owner, guardian and keepers are different keys; the keeper list is readable ═════════════

    function test_L3_owner_guardian_and_keeper_can_never_be_the_same_address() public {
        RhStockRoute.Config memory c = _config(100);
        c.guardian = c.owner;
        vm.expectRevert(); // SStockGuardIsm / RhStockRoute BadConfig
        new RhStockRoute(c);

        vm.startPrank(owner);
        vm.expectRevert(RhStockRoute.BadConfig.selector);
        route.setGuardian(owner);
        vm.expectRevert(SStockGuardIsm.BadConfig.selector);
        guard.setGuardian(owner);
        vm.expectRevert(RhStockRoute.BadConfig.selector);
        route.setKeeper(owner, true);
        // ownership cannot be handed to the guardian or to a keeper
        route.transferOwnership(guardian);
        guard.transferOwnership(guardian);
        vm.stopPrank();
        vm.startPrank(guardian);
        vm.expectRevert(RhStockRoute.BadConfig.selector);
        route.acceptOwnership();
        vm.expectRevert(SStockGuardIsm.BadConfig.selector);
        guard.acceptOwnership();
        vm.stopPrank();
        vm.prank(owner);
        route.transferOwnership(keeperA);
        vm.prank(keeperA);
        vm.expectRevert(RhStockRoute.BadConfig.selector);
        route.acceptOwnership();
    }

    /// The owner can be a contract (a Safe): nothing in the route asks for an EOA.
    function test_L3_a_contract_owner_works() public {
        address safe = address(new MockIsm());
        RhStockRoute.Config memory c = _config(100);
        c.owner = safe;
        RhStockRoute r2 = new RhStockRoute(c);
        vm.startPrank(safe);
        r2.deployRoute(address(usdg), SN_USDG, collateralCode, address(0), 10_000e6, 1 hours);
        r2.setKeeper(keeperA, true);
        r2.addVenue(1, Venue(address(kyber), address(kyber), VENUE_KYBER, true));
        vm.stopPrank();
        assertEq(r2.owner(), safe);
        assertEq(r2.ISM().owner(), safe);
        assertEq(r2.routeCount(), 1);
    }

    function test_L2_keeper_list_and_route_count_are_readable_on_chain() public {
        assertEq(route.routeCount(), 2);
        address[] memory ks = route.keepers();
        assertEq(ks.length, 1);
        assertEq(ks[0], keeperA);
        address k2 = makeAddr("k2");
        address k3 = makeAddr("k3");
        vm.startPrank(owner);
        route.setKeeper(k2, true);
        route.setKeeper(k3, true);
        route.setKeeper(k2, true); // twice on: listed once
        vm.stopPrank();
        assertEq(route.keepers().length, 3);
        vm.prank(guardian);
        route.setKeeper(keeperA, false);
        vm.prank(guardian);
        route.setKeeper(keeperA, false); // twice off: no effect
        ks = route.keepers();
        assertEq(ks.length, 2);
        assertTrue((ks[0] == k2 && ks[1] == k3) || (ks[0] == k3 && ks[1] == k2));
        assertFalse(route.keeper(keeperA));
    }

    // ═════════════ Owner decision 2026-12-11: the platform fee is owner-settable, capped, and never above what was signed ═════════════

    event FeeSet(uint16 feeBps);

    function test_FEE_owner_sets_it_within_the_hard_cap_with_an_event() public {
        assertEq(route.MAX_FEE_BPS(), 100);
        vm.expectEmit(address(route));
        emit FeeSet(50);
        vm.prank(owner);
        route.setFeeBps(50);
        assertEq(route.feeBps(), 50);
        vm.prank(owner);
        route.setFeeBps(0);
        assertEq(route.feeBps(), 0);
        vm.prank(owner);
        vm.expectRevert(RhStockRoute.BadConfig.selector);
        route.setFeeBps(101); // the cap is an immutable: nobody can lift it
        address[3] memory others = [guardian, keeperA, stranger];
        for (uint256 i; i < 3; ++i) {
            vm.prank(others[i]);
            vm.expectRevert(RhStockRoute.Unauthorized.selector);
            route.setFeeBps(10);
        }
        // at deploy: the starting fee is in the config, emitted, and cannot exceed the cap
        RhStockRoute.Config memory c = _config(100);
        c.feeBps = 50;
        vm.expectEmit();
        emit FeeSet(50);
        RhStockRoute r2 = new RhStockRoute(c);
        assertEq(r2.feeBps(), 50);
        c.feeBps = 101;
        vm.expectRevert(RhStockRoute.BadConfig.selector);
        new RhStockRoute(c);
    }

    /// The user signed 0.5%. The owner raises the fee to the 1% cap before the fill (a front-run, or just later): the
    /// order still pays 0.5%, and the user still gets at least the rate they signed.
    function test_FEE_a_raise_never_reaches_a_buy_order_signed_before_it() public {
        vm.prank(owner);
        route.setFeeBps(50);
        BuyOrder memory o = _buyOrder(90e6);
        o.feeBps = 50; // what the quote showed and the hash commits to
        address box = route.buyBoxOf(o);
        _fund(box, 100e6);
        vm.prank(owner);
        route.setFeeBps(100);
        uint256 amountIn = _amountIn(o, 100e6);
        _buy(o);
        assertEq(usdg.balanceOf(feeTo), amountIn * 50 / 10_000, "0.5% as signed, not the 1% set after");
        assertEq(usdg.balanceOf(box), 100e6 - amountIn - amountIn * 50 / 10_000 - o.keeperFee);
        // an order signed AFTER the raise carries the new rate and pays it
        BuyOrder memory n = _buyOrder(90e6);
        n.feeBps = 100;
        n.salt = bytes32(uint256(2));
        _fund(route.buyBoxOf(n), 100e6);
        uint256 f0 = usdg.balanceOf(feeTo);
        uint256 nIn = _amountIn(n, 100e6);
        _buy(n);
        assertEq(usdg.balanceOf(feeTo) - f0, nIn * 100 / 10_000);
    }

    /// A cut applies to every open order at once: the fee charged is min(signed, current).
    function test_FEE_a_cut_reaches_open_orders_at_once_on_buys_and_sells() public {
        BuyOrder memory o = _buyOrder(90e6);
        o.feeBps = 100;
        _fund(route.buyBoxOf(o), 100e6);
        vm.prank(owner);
        route.setFeeBps(50);
        uint256 amountIn = _amountIn(o, 100e6);
        _buy(o);
        assertEq(usdg.balanceOf(feeTo), amountIn * 50 / 10_000);

        nvda.mint(nvdaRouter, 10e18);
        SellOrder memory s = _sellOrder(1e18, 99e6, 98e6);
        s.feeBps = 100;
        address sbox = route.sellBoxOf(s);
        _release(SN_NVDA, nvdaRouter, sbox, 1e18);
        vm.prank(owner);
        route.setFeeBps(0);
        uint256 f0 = usdg.balanceOf(feeTo);
        kyber.setRate(1e8); // 1 NVDA = 100 USDG
        vm.prank(keeperA);
        route.openAndSell(s, KYBER_ID, _kyberRoute(address(nvda), address(usdg), 1e18, sbox));
        assertEq(usdg.balanceOf(feeTo), f0, "fee 0 now: nothing charged although the order allowed 1%");
    }

    function test_FEE_a_raise_never_reaches_a_sell_order_signed_before_it() public {
        vm.prank(owner);
        route.setFeeBps(50);
        nvda.mint(nvdaRouter, 10e18);
        SellOrder memory s = _sellOrder(1e18, 99e6, 98e6);
        s.feeBps = 50;
        address sbox = route.sellBoxOf(s);
        _release(SN_NVDA, nvdaRouter, sbox, 1e18);
        vm.prank(owner);
        route.setFeeBps(100);
        kyber.setRate(1e8);
        vm.prank(keeperA);
        route.openAndSell(s, KYBER_ID, _kyberRoute(address(nvda), address(usdg), 1e18, sbox));
        assertEq(usdg.balanceOf(feeTo), 100e6 * 50 / 10_000, "0.5% of the 100 USDG proceeds");
        assertEq(usdg.balanceOf(lsReceiver), 98e6, "the Layerswap amount the user signed is untouched");
    }

    /// An order that signs more than the hard cap is refused whatever the current fee is; the recipient is permanent.
    function test_FEE_orders_above_the_cap_are_refused_and_the_recipient_cannot_change() public {
        BuyOrder memory o = _buyOrder(90e6);
        o.feeBps = 101;
        address box = route.buyBoxOf(o);
        _fund(box, 100e6);
        vm.prank(keeperA);
        vm.expectRevert(RhBoxBase.BadOrder.selector);
        route.openAndBuy{value: FEE}(o, KYBER_ID, 90e6, _kyberRoute(address(usdg), address(nvda), 90e6, box));
        assertEq(route.FEE_RECIPIENT(), feeTo);
        (bool found,) = address(route).call(abi.encodeWithSignature("setFeeRecipient(address)", stranger));
        assertFalse(found, "there is no setter for the fee recipient");
    }
}
