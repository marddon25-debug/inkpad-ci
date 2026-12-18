// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {StockRouteBase} from "./StockRouteBase.sol";
import {StockSolverDeskDeploy} from "../../script/StockSolverDeskDeploy.s.sol";
import {RhSolverDesk} from "../../src/stockroute/RhSolverDesk.sol";
import {RhSolverSellBox} from "../../src/stockroute/RhSolverSellBox.sol";
import {RhStockRoute} from "../../src/stockroute/RhStockRoute.sol";

/// The owner's deploy script, executed for real against the test route (the script's own chain-id guard is met with
/// vm.chainId; in a test `vm.startBroadcast` acts as the sender, nothing leaves the local EVM).
contract StockSolverDeskDeployTest is StockRouteBase {
    StockSolverDeskDeploy internal s;
    address internal treasury = makeAddr("treasury");
    uint8 internal constant LANE = 7;

    function setUp() public override {
        super.setUp();
        vm.chainId(4663);
        s = new StockSolverDeskDeploy();
    }

    function _desk() internal returns (RhSolverDesk desk) {
        vm.setEnv("ROUTE", vm.toString(address(route)));
        vm.setEnv("SWEEP_TO", vm.toString(treasury));
        vm.setEnv("VENUE_ID", vm.toString(uint256(KYBER_ID)));
        desk = s.run();
    }

    function test_run_deploys_a_desk_bound_to_the_route() public {
        RhSolverDesk desk = _desk();
        assertEq(address(desk.ROUTE()), address(route));
        assertEq(desk.SWEEP_TO(), treasury);
        assertEq(desk.VENUE_ID(), KYBER_ID);
        assertEq(desk.USDG(), address(usdg));
    }

    /// (The environment is shared by tests that run in parallel, so every test sets the same three values.)
    function test_run_refuses_another_chain_and_a_dead_venue() public {
        vm.setEnv("ROUTE", vm.toString(address(route)));
        vm.setEnv("SWEEP_TO", vm.toString(treasury));
        vm.setEnv("VENUE_ID", vm.toString(uint256(KYBER_ID)));
        vm.prank(guardian);
        route.disableVenue(KYBER_ID);
        vm.expectRevert(bytes("venue is not an enabled Kyber venue"));
        s.run();
        vm.chainId(1);
        vm.expectRevert(bytes("not Robinhood Chain 4663"));
        s.run();
    }

    function test_lane_adds_the_fast_sell_box_and_switches_it_on() public {
        s.lane(address(route), LANE);
        assertTrue(route.laneOn(LANE));
        assertTrue(route.sellImplOf(LANE) != route.sellImplOf(0));
        assertEq(route.buyImplOf(LANE), route.buyImplOf(0));
        // add-only: a second run is refused before anything is sent
        vm.expectRevert(bytes("this lane id is taken (lanes are add-only)"));
        s.lane(address(route), LANE);
        vm.expectRevert(bytes("lane 0 is the standard lane"));
        s.lane(address(route), 0);
    }

    function test_check_is_green_only_for_this_builds_desk_and_a_real_lane() public {
        RhSolverDesk desk = _desk();
        // no lane yet: the route itself refuses the read, so the check stops (never green)
        vm.expectRevert(RhStockRoute.NoLane.selector);
        s.check(address(route), address(desk), treasury, LANE);
        s.lane(address(route), LANE);
        s.check(address(route), address(desk), treasury, LANE); // ALL GREEN
        // a desk with another sweep address is not the one the owner expects
        vm.expectRevert(bytes("desk code is not this build's RhSolverDesk"));
        s.check(address(route), address(desk), makeAddr("someone else"), LANE);
        // an address that is not a desk
        vm.expectRevert();
        s.check(address(route), address(usdg), treasury, LANE);
        // a lane that reuses the standard sell box is not the fast lane
        vm.prank(owner);
        route.addLane(8, type(RhSolverSellBox).creationCode, "");
        vm.expectRevert(bytes("the fast lane has no sell box of its own"));
        s.check(address(route), address(desk), treasury, 8);
    }
}
