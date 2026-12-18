// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {RhStockRoute} from "../src/stockroute/RhStockRoute.sol";
import {SStockGuardIsm} from "../src/stockroute/SStockGuardIsm.sol";
import {RhSolverDesk} from "../src/stockroute/RhSolverDesk.sol";
import {RhSolverSellBox} from "../src/stockroute/RhSolverSellBox.sol";
import {Venue, VENUE_KYBER} from "../src/stockroute/lib/Types.sol";

/// @title StockSolverDeskDeploy: the Robinhood Chain side of the STARKPad stocks fast lane (design S)
/// @notice No key lives here and none is read. Whoever signs does so at run time with his own signer
///         (--account <keystore> --sender <addr>, or --ledger). WITHOUT --broadcast every command is a dry run: it
///         simulates against the live chain and prints what it would send.
///
///   1. The solver's desk (ownerless; any funded key may deploy it, the deployer gets no power):
///        ROUTE=0x.. SWEEP_TO=0x.. [VENUE_ID=1] \
///        forge script script/StockSolverDeskDeploy.s.sol --rpc-url $RH_RPC --account <ANY> --sender <ANY address> [--broadcast]
///   2. The fast sell lane on RhStockRoute (OWNER calls; the lane starts off, the second call switches it on):
///        forge script script/StockSolverDeskDeploy.s.sol --sig "lane(address,uint8)" $ROUTE $LANE \
///          --rpc-url $RH_RPC --account <OWNER> --sender $OWNER [--broadcast]
///      When the route's owner is a contract (a Safe) nothing is broadcast: the two calls are simulated as the owner
///      and printed as (to, data) for the Safe's Transaction Builder. Run it with --sender <Safe> and no --broadcast.
///   3. Read-only check (prints ALL GREEN only if every line was read and is right; a read that reverts fails the run):
///        forge script script/StockSolverDeskDeploy.s.sol --sig "check(address,address,address,uint8)" \
///          $ROUTE $DESK $SWEEP_TO $LANE --rpc-url $RH_RPC
///
///   The lane adds one implementation contract (RhSolverSellBox) created by the route itself, so it is bound to the
///   route's immutable USDG. Lanes are add-only: a lane's code never changes; the owner or the guardian can switch a
///   lane's keeper fills off, only the owner back on. Nothing in this file touches RhStockRoute's own code.
contract StockSolverDeskDeploy is Script {
    uint256 internal constant CHAIN_ID = 4663;

    function run() external returns (RhSolverDesk desk) {
        require(block.chainid == CHAIN_ID, "not Robinhood Chain 4663");
        address route = vm.envAddress("ROUTE");
        address sweepTo = vm.envAddress("SWEEP_TO");
        uint8 venueId = uint8(vm.envOr("VENUE_ID", uint256(1)));
        require(route.code.length != 0, "ROUTE has no code");
        require(sweepTo != address(0), "SWEEP_TO is zero");
        Venue memory v = RhStockRoute(payable(route)).venue(venueId);
        require(v.kind == VENUE_KYBER && v.enabled && v.router.code.length != 0, "venue is not an enabled Kyber venue");
        console2.log("Deploying RhSolverDesk (ownerless, no upgrade) with:");
        console2.log("  route", route);
        console2.log("  venue id", uint256(venueId));
        console2.log("  venue router (read from the route at every swap)", v.router);
        console2.log("  sweepTo (permanent; receives stray tokens only)", sweepTo);
        vm.startBroadcast();
        desk = new RhSolverDesk(route, venueId, sweepTo);
        vm.stopBroadcast();
        console2.log("RhSolverDesk", address(desk));
        console2.log("  USDG   ", desk.USDG());
        console2.log("  MAILBOX", desk.MAILBOX());
        console2.log("Without --broadcast nothing was sent: this was a simulation.");
    }

    /// @notice Owner: add the fast sell lane (RhSolverSellBox as the lane's sell box; the buy side reuses lane 0) and
    ///         switch it on.
    function lane(address routeAddr, uint8 laneId) external {
        require(block.chainid == CHAIN_ID, "not Robinhood Chain 4663");
        RhStockRoute route = RhStockRoute(payable(routeAddr));
        address owner = route.owner();
        require(laneId != 0, "lane 0 is the standard lane");
        require(route.laneOf(laneId).buyImpl == address(0), "this lane id is taken (lanes are add-only)");
        bytes memory add = abi.encodeCall(RhStockRoute.addLane, (laneId, "", type(RhSolverSellBox).creationCode));
        bytes memory on = abi.encodeCall(RhStockRoute.setLane, (laneId, true));
        console2.log("route", routeAddr);
        console2.log("owner", owner);
        console2.log("lane id", uint256(laneId));
        console2.log("sell box creation code bytes", type(RhSolverSellBox).creationCode.length);
        if (owner.code.length != 0) {
            // a Safe: simulate as the owner, print the batch, send nothing
            vm.startPrank(owner);
            (bool ok1,) = routeAddr.call(add);
            (bool ok2,) = routeAddr.call(on);
            vm.stopPrank();
            require(ok1 && ok2, "simulation as the owner failed");
            console2.log("OWNER IS A CONTRACT: nothing was sent. Simulated OK as the owner. Execute these two calls from it:");
            console2.log("  to  ", routeAddr);
            console2.log("  data 1 (addLane):");
            console2.logBytes(add);
            console2.log("  data 2 (setLane on):");
            console2.logBytes(on);
        } else {
            vm.startBroadcast(owner);
            route.addLane(laneId, "", type(RhSolverSellBox).creationCode);
            route.setLane(laneId, true);
            vm.stopBroadcast();
        }
        console2.log("fast sell box implementation", route.sellImplOf(laneId));
        console2.log("lane on", route.laneOn(laneId));
        console2.log("Without --broadcast nothing was sent: this was a simulation.");
    }

    /// @notice Read-only (run it without --broadcast). Every `require` below reads the chain; a read that fails
    ///         reverts the script, so the last line is printed only when everything was read and matched.
    function check(address routeAddr, address deskAddr, address sweepTo, uint8 laneId) external {
        require(block.chainid == CHAIN_ID, "not Robinhood Chain 4663");
        RhStockRoute route = RhStockRoute(payable(routeAddr));
        RhSolverDesk desk = RhSolverDesk(payable(deskAddr));
        require(routeAddr.code.length != 0, "route has no code");
        require(deskAddr.code.length != 0, "desk has no code");
        // a reference desk built from this source with the same arguments, in the script's local EVM only (never
        // broadcast): its immutables, and so its runtime code, must equal the deployed one byte for byte
        RhSolverDesk ref = new RhSolverDesk(routeAddr, desk.VENUE_ID(), sweepTo);
        require(deskAddr.codehash == address(ref).codehash, "desk code is not this build's RhSolverDesk");
        console2.log("  ok  desk runtime code = this build of RhSolverDesk with (route, venue, sweepTo)");
        require(address(desk.ROUTE()) == routeAddr, "desk.ROUTE");
        require(desk.USDG() == route.USDG(), "desk.USDG");
        require(desk.MAILBOX() == route.MAILBOX(), "desk.MAILBOX");
        require(desk.SWEEP_TO() == sweepTo && sweepTo != address(0), "desk.SWEEP_TO");
        console2.log("  ok  desk immutables: route, USDG, mailbox, sweepTo");
        Venue memory v = route.venue(desk.VENUE_ID());
        require(v.kind == VENUE_KYBER && v.router.code.length != 0, "desk venue is not a Kyber venue");
        console2.log("  ok  desk venue is the route's Kyber venue; enabled now:", v.enabled);
        require(route.sellImplOf(laneId) != route.sellImplOf(0), "the fast lane has no sell box of its own");
        require(route.buyImplOf(laneId) == route.buyImplOf(0), "the fast lane must reuse the standard buy box");
        address impl = route.sellImplOf(laneId);
        require(impl.code.length != 0, "fast sell box has no code");
        console2.log("  ok  fast lane has its own sell box", impl);
        console2.log("      lane on (keeper fills):", route.laneOn(laneId));
        SStockGuardIsm guard = SStockGuardIsm(address(route.ISM()));
        require(address(guard).code.length != 0, "guard has no code");
        console2.log("  ok  guard read", address(guard));
        console2.log("ALL GREEN (desk and fast sell lane; per-router sale reserve: sn-verify-escrow.mjs)");
    }
}
