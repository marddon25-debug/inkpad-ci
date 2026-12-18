// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {StockRouteBase} from "./StockRouteBase.sol";
import {SStockGuardIsm} from "../../src/stockroute/SStockGuardIsm.sol";
import {SellOrder} from "../../src/stockroute/lib/Types.sol";

/// Regression tests for the guard-only fix of the third audit (docs/audit/STOCKS_AUDIT_ROUND3.md, R3-1). The first
/// test is the auditor's proof (scratch audit3/evm/test/stockroute/Round3.t.sol, test_R3_1_...) with the remedy the
/// fix adds: after the guardian switches the leaked keeper off it calls `voidExpected`, and the banked announcements
/// can no longer reach the sale reserve. It fails on the guard as audited (no `voidExpected`).
contract StockRouteRound3FixTest is StockRouteBase {
    address attacker = makeAddr("attacker");
    address keeperB = makeAddr("keeperB");
    bytes32 constant ATTACKER_SN = bytes32(uint256(0xA77));

    event ExpectedVoided(uint64 floor);

    function setUp() public override {
        super.setUp();
        vm.deal(attacker, 10 ether);
        vm.prank(owner);
        guard.setSaleShare(nvdaRouter, 8_000); // kit default: public 20, reserve 80 of 100 per hour
    }

    function _msg(address to, uint256 amount) internal returns (bytes memory) {
        return mailbox.messageFrom(SN, SN_NVDA, nvdaRouter, abi.encodePacked(bytes32(uint256(uint160(to))), amount));
    }

    function _refused(bytes memory m) internal {
        vm.expectRevert(bytes("Mailbox: ISM verification failed"));
        mailbox.process("", m);
    }

    function _dead(uint256 amount, uint256 salt) internal view returns (SellOrder memory o) {
        o = _sellOrder(amount, 1, 1);
        o.snUser = ATTACKER_SN;
        o.deadline = 1;
        o.lsExpiry = 1;
        o.salt = bytes32(salt);
    }

    /// R3-1 (auditor's sequence): a leaked keeper banks 5 announcements of the whole reserve for made-up orders. The
    /// guardian switches it off AND voids. Every banked release now draws on the public part only (80 > public 20:
    /// refused), the reserve stays full, and the honest keeper's sale of 30 goes through on the reserve.
    function test_R3_1_void_kills_banked_announcements_and_honest_sales_use_the_reserve() public {
        nvda.mint(nvdaRouter, 1_000e18);
        SellOrder[] memory bank = new SellOrder[](5);
        vm.startPrank(keeperA);
        for (uint256 i; i < 5; ++i) {
            bank[i] = _dead(80e18, 1000 + i);
            route.expectRelease(bank[i]);
        }
        vm.stopPrank();
        assertTrue(guard.isExpected(nvdaRouter, route.sellBoxOf(bank[0]), 80e18));

        vm.prank(guardian);
        route.setKeeper(keeperA, false);
        vm.warp(vm.getBlockTimestamp() + 1);
        vm.expectEmit(address(guard));
        emit ExpectedVoided(uint64(vm.getBlockTimestamp()));
        vm.prank(guardian);
        guard.voidExpected();
        assertEq(guard.expectFloor(), vm.getBlockTimestamp());
        vm.prank(owner);
        route.setKeeper(keeperB, true);
        vm.warp(vm.getBlockTimestamp() + 1); // the honest keeper announces in a later second than the void

        for (uint256 i; i < 5; ++i) {
            SellOrder memory honest = _sellOrder(30e18, 1e6, 1e6);
            honest.salt = bytes32(uint256(77 + i));
            vm.prank(keeperB);
            route.expectRelease(honest);
            address hbox = route.sellBoxOf(honest);
            assertTrue(guard.isExpected(nvdaRouter, hbox, 30e18));

            address box = route.sellBoxOf(bank[i]);
            assertFalse(guard.isExpected(nvdaRouter, box, 80e18), "voided");
            assertEq(guard.availableSale(nvdaRouter), 80e18, "reserve full");
            _refused(_msg(box, 80e18)); // void: public part only, 80 > 20
            assertEq(guard.availableSale(nvdaRouter), 80e18, "reserve untouched by the banked announcement");

            mailbox.process("", _msg(hbox, 30e18)); // the honest sale draws on the reserve at once
            assertEq(guard.availableSale(nvdaRouter), 50e18);
            assertEq(guard.available(nvdaRouter), 20e18, "public part untouched");
            vm.warp(vm.getBlockTimestamp() + 1 hours);
        }
    }

    /// Who may void: guardian and owner only; not a keeper, not the pauser, not a stranger.
    function test_R3_1_void_roles() public {
        address[3] memory nope = [keeperA, pauser, stranger];
        for (uint256 i; i < 3; ++i) {
            vm.prank(nope[i]);
            vm.expectRevert(SStockGuardIsm.Unauthorized.selector);
            guard.voidExpected();
        }
        vm.prank(owner);
        guard.voidExpected();
        vm.prank(guardian);
        guard.voidExpected();
    }

    /// A void never strands an honest in-flight sale: its announcement is voided with the rest, the release then needs
    /// the public part, and a current keeper's new announcement (a later second) restores the reserve path. An
    /// announcement in the same second as the void is void too (documented), and the next second's is not.
    function test_R3_1_void_does_not_strand_an_honest_sale() public {
        nvda.mint(nvdaRouter, 1_000e18);
        SellOrder memory o = _sellOrder(50e18, 1e6, 1e6);
        address box = route.sellBoxOf(o);
        vm.prank(keeperA);
        route.expectRelease(o);
        vm.prank(guardian);
        guard.voidExpected();
        assertFalse(guard.isExpected(nvdaRouter, box, 50e18));
        _refused(_msg(box, 50e18)); // 50 > public 20

        vm.prank(keeperA); // same second as the void: still void
        route.expectRelease(o);
        assertFalse(guard.isExpected(nvdaRouter, box, 50e18), "same-second announcement is void");

        vm.warp(vm.getBlockTimestamp() + 1);
        vm.prank(keeperA);
        route.expectRelease(o);
        assertTrue(guard.isExpected(nvdaRouter, box, 50e18));
        mailbox.process("", _msg(box, 50e18));
        assertEq(guard.availableSale(nvdaRouter), 30e18);
        assertFalse(guard.isExpected(nvdaRouter, box, 50e18), "one use");
    }

    /// A void does not move the heartbeat: the reserve does not open early, and a later void never re-validates.
    function test_R3_1_void_keeps_lastExpect_and_floor_only_rises() public {
        vm.warp(vm.getBlockTimestamp() + 3 days);
        uint64 le = guard.lastExpect();
        vm.prank(owner);
        guard.voidExpected();
        assertEq(guard.lastExpect(), le);
        assertFalse(guard.reserveOpen());
        uint64 f1 = guard.expectFloor();
        vm.warp(vm.getBlockTimestamp() + 10);
        vm.prank(guardian);
        guard.voidExpected();
        assertGt(guard.expectFloor(), f1);
    }
}
