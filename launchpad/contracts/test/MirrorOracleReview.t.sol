// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {MirrorOracle} from "../src/mirror/MirrorOracle.sol";

/// Regressions for the 2026-10-27 v3 review: each was a failing PoC against the first oracle; each
/// asserts the invariant the oracle claims, and passes since the fix.
contract MirrorV3ReviewTest is Test {
    MirrorOracle oracle;
    address owner = makeAddr("owner");
    address guardian = makeAddr("guardian");
    address reporter = makeAddr("reporter"); // treat as stolen in the oracle PoCs
    address A = makeAddr("UniTSLA");
    address B = makeAddr("UniNVDA");

    function setUp() public {
        vm.warp(1_800_000_000);
        oracle = new MirrorOracle(owner, guardian, reporter);
        address[] memory ts = new address[](2);
        (ts[0], ts[1]) = (A, B);
        vm.prank(owner);
        oracle.configure(ts, 1 hours);
    }

    /// A feed's first price comes from the guardian; later ones from the reporter.
    function _first(address t, uint128 p) internal {
        vm.prank(guardian);
        oracle.confirmPrice(t, p, uint64(vm.getBlockTimestamp()));
    }

    function _push1(address t, uint128 p) internal {
        address[] memory a = new address[](1);
        uint128[] memory ps = new uint128[](1);
        uint64[] memory tt = new uint64[](1);
        (a[0], ps[0], tt[0]) = (t, p, uint64(vm.getBlockTimestamp()));
        vm.prank(reporter);
        oracle.push(a, ps, tt);
    }

    /// Claim: a reporter may move a price at most maxMoveBps (15%) per `window` (1h) without the guardian.
    /// Bug: the anchor re-bases lazily on the LAST PRICE IN FORCE when a window rolls, so a push at the
    /// end of one window plus a push at the start of the next compounds: +32.25% within 1 second.
    function test_regression_oracle_window_boundary_double_move() public {
        _first(A, 100e8); // anchor = 100 at t0
        vm.warp(vm.getBlockTimestamp() + 3599);
        _push1(A, 115e8); // +15% vs anchor: allowed
        vm.warp(vm.getBlockTimestamp() + 1); // the window rolls: anchor := 115
        _push1(A, 13225e6); // +15% vs 115
        (uint256 p,,) = oracle.priceOf(A);
        // within ONE window-length (3600 s, in fact the last 1 s) the price moved 32.25% from 100
        assertLe(p, 115e8, "moved past maxMoveBps within one window without the guardian");
    }

    /// Same mechanism over a day: 24 chained windows => 1.15^24 ~= 28.6x with no guardian action.
    function test_regression_oracle_day_drift() public {
        _first(A, 100e8);
        uint128 p = 100e8;
        for (uint256 i; i < 24; i++) {
            vm.warp(vm.getBlockTimestamp() + 1 hours);
            p = p * 115 / 100;
            _push1(A, p);
        }
        (uint256 now_,,) = oracle.priceOf(A);
        assertLe(now_, 200e8, "a stolen reporter key multiplied the price >2x in a day");
    }

    /// Bug: one out-of-bound (or frozen) token reverts the WHOLE batch, so every other feed in it goes
    /// stale. mirror-keeper.mjs checks a move against the CURRENT oracle price, not the window anchor,
    /// so a normal intra-window move (100 -> 110 -> 118) reaches the oracle and bricks the batch.
    function test_regression_oracle_one_bad_token_stales_the_whole_batch() public {
        _first(A, 100e8);
        _first(B, 50e8);
        vm.warp(vm.getBlockTimestamp() + 600);
        _push1(A, 110e8); // +10% vs anchor 100
        vm.warp(vm.getBlockTimestamp() + 600);
        // keeper script: A 110 -> 118 is +7.3% (under its 15% filter), B is a routine refresh
        address[] memory a = new address[](2);
        uint128[] memory ps = new uint128[](2);
        uint64[] memory tt = new uint64[](2);
        (a[0], ps[0], tt[0]) = (A, 118e8, uint64(vm.getBlockTimestamp()));
        (a[1], ps[1], tt[1]) = (B, 51e8, uint64(vm.getBlockTimestamp()));
        vm.prank(reporter);
        try oracle.push(a, ps, tt) {} catch {}
        (uint256 pb, uint256 tb,) = oracle.priceOf(B);
        assertEq(pb, 51e8, "B's routine update was dropped because A was out of bound");
        assertEq(tb, vm.getBlockTimestamp());
    }

    /// Same: the guardian freezing ONE feed reverts every batch that includes it.
    function test_regression_oracle_frozen_token_stales_the_whole_batch() public {
        _first(A, 100e8);
        _first(B, 50e8);
        vm.prank(guardian);
        oracle.setFrozen(A, true);
        vm.warp(vm.getBlockTimestamp() + 60);
        address[] memory a = new address[](2);
        uint128[] memory ps = new uint128[](2);
        uint64[] memory tt = new uint64[](2);
        (a[0], ps[0], tt[0]) = (A, 100e8, uint64(vm.getBlockTimestamp()));
        (a[1], ps[1], tt[1]) = (B, 50e8, uint64(vm.getBlockTimestamp()));
        vm.prank(reporter);
        try oracle.push(a, ps, tt) {} catch {}
        (, uint256 tb,) = oracle.priceOf(B);
        assertEq(tb, vm.getBlockTimestamp(), "B not refreshed because A is frozen");
    }

    /// Bug: the FIRST price of a feed is unbounded: a stolen reporter key sets any value with no guardian.
    function test_regression_oracle_first_price_unbounded() public {
        _push1(A, 1); // $0.00000001, by the reporter alone: skipped
        (uint256 p,, bool fresh) = oracle.priceOf(A);
        assertTrue(!(fresh && p == 1), "reporter alone set an arbitrary first price that reads fresh");
    }
}
