// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {StockRouteBase} from "./StockRouteBase.sol";
import {RhStockRoute} from "../../src/stockroute/RhStockRoute.sol";
import {RhBoxBase} from "../../src/stockroute/RhBoxBase.sol";
import {SStockGuardIsm} from "../../src/stockroute/SStockGuardIsm.sol";
import {SellOrder, IHypCollateral, KIND_SELL, ACTION_PAY_TO_EVM} from "../../src/stockroute/lib/Types.sol";

/// Regression tests for the contract-side fixes of the second audit (docs/audit/STOCKS_AUDIT_ROUND2.md). The H-1 and
/// L-1 tests start from the auditor's proofs (scratch audit2/evm/test/Round2.t.sol): same steps, the outcome the fix
/// must produce. Each fails on the contracts as audited.
contract StockRouteRound2FixTest is StockRouteBase {
    address attacker = makeAddr("attacker");
    bytes32 constant ATTACKER_SN = bytes32(uint256(0xA77));
    uint256 constant WEEK = 7 days;

    function setUp() public override {
        super.setUp();
        vm.deal(attacker, 10 ether);
    }

    function _reserve80() internal {
        vm.prank(owner);
        guard.setSaleShare(nvdaRouter, 8_000); // kit default: public 20e18, reserve 80e18 of 100e18/h
    }

    function _msg(address to, uint256 amount) internal returns (bytes memory) {
        return mailbox.messageFrom(SN, SN_NVDA, nvdaRouter, abi.encodePacked(bytes32(uint256(uint160(to))), amount));
    }

    function _refused(bytes memory m) internal {
        vm.expectRevert(bytes("Mailbox: ISM verification failed"));
        mailbox.process("", m);
    }

    function _announce(SellOrder memory o) internal {
        vm.prank(keeperA);
        route.expectRelease(o);
    }

    function _sell(uint256 amount, uint256 salt) internal view returns (SellOrder memory o) {
        o = _sellOrder(amount, 1e6, 1e6);
        o.salt = bytes32(salt);
    }

    /// The box's whole token balance goes home as S- and the last dispatch pays USER.
    function _strangerReturns(SellOrder memory o, uint256 amount) internal {
        address box = route.sellBoxOf(o);
        vm.prank(stranger);
        route.returnSell{value: FEE}(o);
        (, bytes32 to, uint256 sent) = _lastWarp();
        assertEq(to, USER, "to the seller");
        assertEq(sent, amount, "all of it");
        assertEq(nvda.balanceOf(box), 0);
    }

    // ═════════════ H-1: a sale above the public part can no longer be locked in the router ═════════════

    /// Auditor's proof (a), fixed: the site accepted a 50-share sale (public part 20), nobody announced it before the
    /// deadline. The keeper announces it AFTER the deadline (with fills switched off, too), the release lands on the
    /// reserve, and the stock goes back to the seller. Before the fix: `expectRelease` reverted TooLate and the
    /// message was refused for ever.
    function test_R2H1a_unannounced_sale_above_the_public_part_is_announced_late_and_goes_home() public {
        _reserve80();
        nvda.mint(nvdaRouter, 100e18);
        SellOrder memory o = _sellOrder(50e18, 4_900e6, 4_890e6);
        address box = route.sellBoxOf(o);
        bytes memory m = _msg(box, 50e18);
        _refused(m); // not announced: public room only
        vm.warp(uint256(o.deadline) + 1);
        vm.prank(guardian);
        route.setLane(0, false); // an emergency stop of fills does not block a return-only announcement
        _announce(o);
        mailbox.process("", m); // anyone delivers it
        assertEq(nvda.balanceOf(box), 50e18);
        assertEq(guard.available(nvdaRouter), 20e18, "public part untouched");
        assertEq(guard.availableSale(nvdaRouter), 30e18, "the reserve paid for it");
        vm.warp(uint256(o.deadline) + GRACE + 1);
        _strangerReturns(o, 50e18);
    }

    /// Auditor's proof (b), fixed: announced in time, a 40-minute watchdog pause holds the release past the deadline.
    /// The announcement does not expire, so the release passes once the pause ends.
    function test_R2H1b_announced_sale_delayed_past_its_deadline_by_a_pause_still_passes() public {
        _reserve80();
        nvda.mint(nvdaRouter, 100e18);
        SellOrder memory o = _sellOrder(50e18, 4_900e6, 4_890e6);
        address box = route.sellBoxOf(o);
        _announce(o);
        vm.prank(pauser);
        guard.pause(uint64(vm.getBlockTimestamp() + 40 minutes));
        bytes memory m = _msg(box, 50e18);
        _refused(m);
        vm.warp(vm.getBlockTimestamp() + 41 minutes); // pause over, order's 30-minute deadline over
        assertFalse(guard.paused());
        mailbox.process("", m);
        assertEq(nvda.balanceOf(box), 50e18);
        vm.warp(uint256(o.deadline) + GRACE + 1);
        _strangerReturns(o, 50e18);
    }

    /// No keeper at all for a week (STARKPad gone): the reserve opens to every release, so the stranded sale needs
    /// neither the keeper nor the owner. Not one second early.
    function test_R2H1c_no_keeper_for_a_week_opens_the_reserve_to_any_release() public {
        _reserve80();
        nvda.mint(nvdaRouter, 100e18);
        uint256 t0 = vm.getBlockTimestamp();
        assertEq(guard.lastExpect(), t0, "the clock starts at deploy: the reserve is closed from the start");
        SellOrder memory o = _sellOrder(50e18, 4_900e6, 4_890e6);
        address box = route.sellBoxOf(o);
        bytes memory m = _msg(box, 50e18);
        vm.warp(t0 + WEEK);
        assertFalse(guard.reserveOpen());
        _refused(m); // exactly KEEPERLESS after the last announcement: still closed
        vm.warp(t0 + WEEK + 1);
        assertTrue(guard.reserveOpen());
        mailbox.process("", m);
        assertEq(nvda.balanceOf(box), 50e18);
        assertEq(guard.availableSale(nvdaRouter), 30e18);
        _strangerReturns(o, 50e18);
        // the same holds for every release now, and the total is still one capacity per window
        _release(SN_NVDA, nvdaRouter, attacker, 50e18); // 30 reserve + 20 public
        assertEq(guard.available(nvdaRouter) + guard.availableSale(nvdaRouter), 0);
        _refused(_msg(attacker, 1));
    }

    /// The reserve cannot be drained early by anyone but a keeper: before KEEPERLESS has passed since the last
    /// announcement, an unannounced release sees the public part only; only a keeper can announce; every
    /// announcement (any order, even a dead one) pushes the opening back.
    function test_R2H1d_the_reserve_is_not_drained_early_by_a_non_keeper() public {
        _reserve80();
        nvda.mint(nvdaRouter, 1_000e18);
        uint256 t0 = vm.getBlockTimestamp();
        vm.prank(attacker);
        vm.expectRevert(RhStockRoute.NotKeeper.selector);
        route.expectRelease(_sell(30e18, 1));
        vm.prank(attacker);
        vm.expectRevert(SStockGuardIsm.Unauthorized.selector);
        guard.expect(nvdaRouter, attacker, 30e18);
        for (uint256 day; day < 7; ++day) {
            vm.warp(t0 + day * 1 days + 1 hours);
            _release(SN_NVDA, nvdaRouter, attacker, 20e18); // the whole public part
            _refused(_msg(attacker, 1)); // not one unit of the reserve
            assertEq(guard.availableSale(nvdaRouter), 80e18);
        }
        // a keeper heartbeat on day 6 (a dead made-up order is enough) moves the opening to day 13
        uint256 hb = t0 + 6 days + 2 hours;
        vm.warp(hb);
        SellOrder memory dead = _sell(1, 99);
        dead.deadline = uint64(t0);
        _announce(dead);
        assertEq(guard.lastExpect(), hb);
        vm.warp(hb + WEEK);
        _release(SN_NVDA, nvdaRouter, attacker, 20e18);
        _refused(_msg(attacker, 1));
        vm.warp(hb + WEEK + 1);
        _release(SN_NVDA, nvdaRouter, attacker, 1);
        assertEq(guard.availableSale(nvdaRouter), 80e18 - 1, "only now");
    }

    /// The audit's section 7 (sell side and home box), walked with the kit's 80% reserve: STARKPad's keeper does its
    /// last action at t0 and then vanishes; the owner never acts. Every state is left by a stranger (or the seller's
    /// own Starknet message for a rescue), and every unit reaches the seller.
    function test_R2H1_terminal_states_every_sell_state_exits_without_starkpad() public {
        _reserve80();
        nvda.mint(nvdaRouter, 500e18);
        kyber.setRate(1e8); // 1 NVDA = 100 USDG
        uint256 t0 = vm.getBlockTimestamp();
        // 1. burned, release not delivered, within the public capacity
        SellOrder memory a = _sell(10e18, 1);
        bytes memory ma = _msg(route.sellBoxOf(a), 10e18);
        // 2. burned, release not delivered, ABOVE the public capacity, never announced (the H-1 lock)
        SellOrder memory b = _sell(50e18, 2);
        bytes memory mb = _msg(route.sellBoxOf(b), 50e18);
        // 3. above the public capacity, announced in time, release held past the deadline
        SellOrder memory c = _sell(50e18, 3);
        bytes memory mc = _msg(route.sellBoxOf(c), 50e18);
        _announce(c); // the keeper's last act
        // 4. release in the box, not sold
        SellOrder memory d = _sell(5e18, 4);
        _release(SN_NVDA, nvdaRouter, route.sellBoxOf(d), 5e18);
        // 5. sold, surplus above the keeper fee, nothing attached for its return
        SellOrder memory e = _sellOrder(1e18, 99e6, 99e6);
        e.salt = bytes32(uint256(5));
        address eb = route.sellBoxOf(e);
        _release(SN_NVDA, nvdaRouter, eb, 1e18);
        vm.prank(keeperA);
        route.openAndSell(e, KYBER_ID, _kyberRoute(address(nvda), address(usdg), 1e18, eb));
        assertEq(usdg.balanceOf(eb), 900_000, "surplus 0.90 USDG");
        // 6. sold, surplus at or under the keeper fee: the seller's rescue
        SellOrder memory f = _sellOrder(1e18, 99e6, 99_820_000);
        f.salt = bytes32(uint256(6));
        address fb = route.sellBoxOf(f);
        _release(SN_NVDA, nvdaRouter, fb, 1e18);
        vm.prank(keeperA);
        route.openAndSell(f, KYBER_ID, _kyberRoute(address(nvda), address(usdg), 1e18, fb));
        assertEq(usdg.balanceOf(fb), 80_000);
        // 7. a Layerswap refund in the home box
        address home = route.homeBoxOf(USER);
        usdg.mint(home, 40e6);
        // 8. returned (a crumb), then the real release lands
        SellOrder memory g = _sell(3e18, 8);
        address gb = route.sellBoxOf(g);
        nvda.mint(gb, 1);
        bytes memory mg = _msg(gb, 3e18);

        // ── STARKPad is gone from here on: only `stranger` and the seller's Starknet account act ──
        vm.warp(t0 + WEEK + 1);
        assertTrue(guard.reserveOpen());
        mailbox.process("", mc); // announced: reserve
        mailbox.process("", ma); // public
        vm.warp(vm.getBlockTimestamp() + 1 hours);
        mailbox.process("", mb); // unannounced, above the public part: the open reserve
        vm.prank(stranger);
        route.returnSell{value: FEE}(g); // the crumb (8)
        mailbox.process("", mg); // the real release lands in a RETURNED box
        _strangerReturns(a, 10e18);
        _strangerReturns(b, 50e18);
        _strangerReturns(c, 50e18);
        _strangerReturns(d, 5e18);
        vm.prank(stranger);
        route.sweepSell{value: FEE}(e, address(usdg));
        (, bytes32 to, uint256 sent) = _lastWarp();
        assertEq(to, USER);
        assertEq(sent, 900_000 - e.keeperFee, "surplus less one keeper fee to whoever fronts the Hyperlane fee");
        vm.prank(stranger);
        route.sweepSell{value: FEE}(g, address(nvda));
        (, to, sent) = _lastWarp();
        assertEq(sent, 3e18);
        assertEq(nvda.balanceOf(gb), 0);
        vm.prank(stranger);
        route.noteHome(USER, address(usdg));
        vm.warp(vm.getBlockTimestamp() + GRACE + 1);
        vm.prank(stranger);
        route.flushHome{value: FEE}(USER, address(usdg));
        (, to, sent) = _lastWarp();
        assertEq(to, USER);
        assertEq(sent, 40e6);
        // (6): only the seller's own rescue moves a surplus at or under the keeper fee; anyone executes it
        address payTo = makeAddr("sellersEvm");
        mailbox.inbound(
            SN, USER, address(route),
            abi.encode(KIND_SELL, abi.encode(f), ACTION_PAY_TO_EVM, payTo, bytes32(0), address(0), uint256(0), uint64(0), uint64(1))
        );
        vm.warp(vm.getBlockTimestamp() + 2 hours);
        vm.prank(stranger);
        route.executeRescue(KIND_SELL, abi.encode(f), new address[](0));
        assertEq(usdg.balanceOf(payTo), 80_000);
    }

    /// THE BOUND THAT MATTERS, with the round-2 changes in play: announcements that never expire, announcements of
    /// dead orders, stale announcements used weeks later, and keeperless stretches where every release may use the
    /// reserve. What leaves the router is still at most one capacity plus the linear refill, from the start AND from
    /// every point after a long quiet stretch (when both parts are full again).
    function testFuzz_R2H1_total_outflow_bound_holds_with_permanent_announcements_and_an_open_reserve(
        uint256 seed,
        uint16 share
    ) public {
        share = uint16(bound(share, 0, 10_000));
        vm.prank(owner);
        guard.setSaleShare(nvdaRouter, share);
        nvda.mint(nvdaRouter, 1_000_000e18);
        nvda.mint(attacker, 1_000e18);
        vm.prank(attacker);
        nvda.approve(nvdaRouter, type(uint256).max);
        uint256 t0 = vm.getBlockTimestamp();
        uint256 out;
        uint256 c0 = t0; // a checkpoint: the start, or the end of a quiet stretch of at least one window
        uint256 cOut;
        SellOrder[] memory announced = new SellOrder[](48);
        uint256 na;
        for (uint256 i; i < 48; ++i) {
            seed = uint256(keccak256(abi.encode(seed, i)));
            uint256 amount = bound(seed >> 8, 1, 60e18);
            uint256 kind = seed % 7;
            if (kind == 0) {
                vm.warp(vm.getBlockTimestamp() + bound(seed >> 40, 1, 50 minutes));
            } else if (kind == 1) {
                // a long quiet stretch: past KEEPERLESS often enough to open the reserve
                vm.warp(vm.getBlockTimestamp() + bound(seed >> 40, 2 hours, 9 days));
                (c0, cOut) = (vm.getBlockTimestamp(), 0);
            } else if (kind == 2) {
                uint256 lock = bound(amount, 1, nvda.balanceOf(attacker));
                vm.prank(attacker);
                IHypCollateral(nvdaRouter).transferRemote{value: FEE}(SN, ATTACKER_SN, lock);
            } else if (kind == 3) {
                vm.prank(owner);
                guard.setSaleShare(nvdaRouter, uint16(seed >> 60) % 10_001);
            } else if (kind == 4) {
                // announce, live or dead; it is used now, later, or never
                SellOrder memory o = _sell(amount, i + 1);
                if ((seed >> 100) % 2 == 0) o.deadline = uint64(vm.getBlockTimestamp() - 1);
                _announce(o);
                announced[na++] = o;
            } else {
                address to = attacker;
                if (kind == 5 && na != 0) {
                    SellOrder memory o = announced[(seed >> 120) % na];
                    to = route.sellBoxOf(o);
                    amount = o.amount;
                }
                try mailbox.process("", _msg(to, amount)) {
                    out += amount;
                    cOut += amount;
                } catch {}
            }
            uint256 now_ = vm.getBlockTimestamp();
            assertLe(out, 100e18 + (now_ - t0) * 100e18 / 1 hours, "more left than one bucket ever allowed");
            assertLe(cOut, 100e18 + (now_ - c0) * 100e18 / 1 hours, "more left since the checkpoint than one bucket");
            assertLe(guard.available(nvdaRouter) + guard.availableSale(nvdaRouter), 100e18, "room above the capacity");
            assertEq(guard.capacityOf(nvdaRouter), 100e18);
        }
    }

    // ═════════════ L-1: a dust notice can no longer double the home-box wait ═════════════

    /// Auditor's proof, fixed: the stranger's 1-unit notice is refused, so the user's refund is put on notice when it
    /// lands and leaves after ONE grace, in one paid flush.
    function test_R2L1_dust_notice_cannot_make_the_refund_wait_two_graces() public {
        address home = route.homeBoxOf(USER);
        usdg.mint(home, 1);
        vm.prank(attacker);
        vm.expectRevert(RhStockRoute.Nothing.selector);
        route.noteHome(USER, address(usdg));
        usdg.mint(home, SURPLUS_MIN_TEST - 2); // just under SURPLUS_MIN in all
        vm.prank(attacker);
        vm.expectRevert(RhStockRoute.Nothing.selector);
        route.noteHome(USER, address(usdg));
        uint256 t0 = vm.getBlockTimestamp();
        vm.warp(t0 + 1);
        usdg.mint(home, 100e6); // Layerswap's refund of the user's sale
        vm.prank(stranger);
        route.noteHome(USER, address(usdg));
        vm.warp(t0 + 1 + GRACE + 1); // one grace after the refund arrived
        vm.prank(stranger);
        route.flushHome{value: FEE}(USER, address(usdg));
        (, bytes32 to, uint256 amount) = _lastWarp();
        assertEq(to, USER);
        assertEq(amount, 100e6 + SURPLUS_MIN_TEST - 1, "the refund (and the dust) in one flush");
        assertEq(usdg.balanceOf(home), 0);
        // a stock token has no USDG minimum (a home box only ever receives USDG from Layerswap)
        nvda.mint(nvdaRouter, 1e18);
        _release(SN_NVDA, nvdaRouter, home, 1);
        vm.prank(stranger);
        route.noteHome(USER, address(nvda));
    }

    uint256 constant SURPLUS_MIN_TEST = 500_000; // StockRouteBase._config surplusMin

    // ═════════════ L-5: the pauser is its own key ═════════════

    function test_R2L5_pauser_is_never_owner_guardian_or_keeper() public {
        assertEq(route.SURPLUS_MIN(), SURPLUS_MIN_TEST);
        vm.startPrank(owner);
        vm.expectRevert(SStockGuardIsm.BadConfig.selector);
        guard.setPauser(owner);
        vm.expectRevert(SStockGuardIsm.BadConfig.selector);
        guard.setPauser(guardian);
        vm.expectRevert(SStockGuardIsm.BadConfig.selector);
        guard.setPauser(keeperA);
        // the other way round: the pauser can become neither guard guardian nor guard owner (a keeper: refused by the
        // kit's `wire` and `check`; the route itself does not read the pauser, runtime size)
        vm.expectRevert(SStockGuardIsm.BadConfig.selector);
        guard.setGuardian(pauser);
        guard.transferOwnership(pauser);
        vm.stopPrank();
        vm.prank(pauser);
        vm.expectRevert(SStockGuardIsm.BadConfig.selector);
        guard.acceptOwnership();
        // a fresh key is fine; the guardian may still revoke it
        address p2 = makeAddr("p2");
        vm.prank(owner);
        guard.setPauser(p2);
        assertEq(guard.pauser(), p2);
        vm.prank(guardian);
        guard.setPauser(address(0));
        assertEq(guard.pauser(), address(0));
        // and at deploy
        RhStockRoute.Config memory c = _config(100);
        c.pauser = owner;
        vm.expectRevert(SStockGuardIsm.BadConfig.selector);
        new RhStockRoute(c);
        c.pauser = guardian;
        vm.expectRevert(SStockGuardIsm.BadConfig.selector);
        new RhStockRoute(c);
    }

    // ═════════════ L-2: documented bound (no bytecode change) ═════════════

    /// Auditor's L-2 proof, kept as a pin of the documented bound: a sale surplus at or under the keeper fee is left for
    /// the seller's rescue; one above it, sold with no Hyperlane fee attached, pays one more keeper fee when swept.
    function test_R2L2_surplus_dust_and_second_keeper_fee_stay_bounded_by_one_keeper_fee() public {
        nvda.mint(nvdaRouter, 10e18);
        kyber.setRate(1e8);
        SellOrder memory o = _sellOrder(1e18, 99e6, 99_820_000);
        address box = route.sellBoxOf(o);
        _release(SN_NVDA, nvdaRouter, box, 1e18);
        vm.prank(keeperA);
        route.openAndSell(o, KYBER_ID, _kyberRoute(address(nvda), address(usdg), 1e18, box));
        assertEq(usdg.balanceOf(box), 80_000);
        vm.warp(uint256(o.deadline) + GRACE + 1);
        vm.prank(stranger);
        vm.expectRevert(RhBoxBase.Nothing.selector);
        route.sweepSell{value: FEE}(o, address(usdg));
        assertLe(usdg.balanceOf(box), o.keeperFee, "what stays is at most one keeper fee");
        SellOrder memory p = _sellOrder(1e18, 99e6, 99e6);
        p.salt = bytes32(uint256(7));
        address pbox = route.sellBoxOf(p);
        _release(SN_NVDA, nvdaRouter, pbox, 1e18);
        uint256 k0 = usdg.balanceOf(keeperA);
        vm.startPrank(keeperA);
        route.openAndSell(p, KYBER_ID, _kyberRoute(address(nvda), address(usdg), 1e18, pbox));
        route.sweepSell{value: FEE}(p, address(usdg));
        vm.stopPrank();
        assertEq(usdg.balanceOf(keeperA) - k0, 2 * p.keeperFee, "two keeper fees for one sale: the documented bound");
    }
}
