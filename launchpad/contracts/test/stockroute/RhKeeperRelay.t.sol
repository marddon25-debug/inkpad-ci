// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {StockRouteBase} from "./StockRouteBase.sol";
import {RhKeeperRelay} from "../../src/stockroute/RhKeeperRelay.sol";
import {RhStockRoute} from "../../src/stockroute/RhStockRoute.sol";
import {BuyOrder, SellOrder} from "../../src/stockroute/lib/Types.sol";

/// v1.1 keeper helper: release + sale in one transaction, buy bursts, and what a compromised operator can (not) do.
contract RhKeeperRelayTest is StockRouteBase {
    RhKeeperRelay relay;
    address relayOwner = makeAddr("relayOwner");
    address op = makeAddr("operatorHotKey");

    function setUp() public override {
        super.setUp();
        relay = new RhKeeperRelay(route, relayOwner);
        vm.prank(relayOwner);
        relay.setOperator(op, true);
        vm.prank(owner);
        route.setKeeper(address(relay), true);
        vm.deal(op, 10 ether);
    }

    function _releaseMsg(address box, uint256 amount) internal returns (bytes memory) {
        return mailbox.messageFrom(SN, SN_NVDA, nvdaRouter, abi.encodePacked(bytes32(uint256(uint160(box))), amount));
    }

    function _sell(uint256 amount) internal returns (SellOrder memory o, address box, bytes memory route_) {
        _seedCollateral(10e18);
        o = _sellOrder(amount, 99e6, 98e6);
        box = route.sellBoxOf(o);
        route_ = _genericRoute(address(nvda), address(usdg), amount, 100e6, box);
    }

    /// The bucket and the collateral router need stock to release (an earlier buy left it there).
    function _seedCollateral(uint256 amount) internal {
        nvda.mint(nvdaRouter, amount);
    }

    function test_process_and_sell_in_one_transaction() public {
        (SellOrder memory o, address box, bytes memory r) = _sell(1e18);
        bytes memory m = _releaseMsg(box, 1e18);
        uint256 d0 = depository.count();
        vm.prank(op);
        (bool sold, address b) = relay.processAndSell("", m, o, DELTA_ID, r, 0);
        assertTrue(sold);
        assertEq(b, box);
        assertTrue(mailbox.delivered(keccak256(m)));
        assertEq(depository.count(), d0 + 1, "deposited into the user's Layerswap swap in the same tx");
        assertEq(usdg.balanceOf(address(relay)), o.keeperFee, "the keeper fee accrues to the relay");
    }

    function test_already_delivered_release_is_skipped() public {
        (SellOrder memory o, address box, bytes memory r) = _sell(1e18);
        bytes memory m = _releaseMsg(box, 1e18);
        mailbox.process("", m); // someone else (Hyperlane's relayer) delivered first
        vm.prank(op);
        (bool sold,) = relay.processAndSell("", m, o, DELTA_ID, r, 0);
        assertTrue(sold);
    }

    function test_failed_sale_keeps_the_delivery() public {
        (SellOrder memory o, address box, bytes memory r) = _sell(1e18);
        o.minOut = 1e30; // unreachable floor
        box = route.sellBoxOf(o);
        r = _genericRoute(address(nvda), address(usdg), 1e18, 100e6, box);
        bytes memory m = _releaseMsg(box, 1e18);
        vm.prank(op);
        (bool sold,) = relay.processAndSell("", m, o, DELTA_ID, r, 0);
        assertFalse(sold);
        assertTrue(mailbox.delivered(keccak256(m)));
        assertEq(nvda.balanceOf(box), 1e18, "the stock waits in the box for a retry or returnSell");
        vm.warp(o.deadline + GRACE + 1);
        route.returnSell{value: FEE}(o);
        assertEq(nvda.balanceOf(box), 0);
    }

    function test_buy_many_one_failure_does_not_stop_the_rest() public {
        RhKeeperRelay.Buy[] memory bs = new RhKeeperRelay.Buy[](3);
        for (uint256 i; i < 3; ++i) {
            BuyOrder memory o = _buyOrder(10e6 + i);
            address box = route.buyBoxOf(o);
            _fund(box, 20e6);
            uint256 amountIn = _amountIn(o, 20e6);
            bs[i] = RhKeeperRelay.Buy(o, KYBER_ID, amountIn, _kyberRoute(address(usdg), address(nvda), amountIn, box), FEE);
        }
        bs[1].amountIn = 30e6; // more than the box holds: this one reverts
        vm.prank(op);
        uint256 ok = relay.buyMany{value: 3 * FEE}(bs);
        assertEq(ok, 2);
        assertEq(usdg.balanceOf(address(relay)), 2 * bs[0].o.keeperFee);
    }

    /// A stolen operator key fills orders (inside the user's floors) and burns relay ETH on Hyperlane fees; it cannot
    /// withdraw, add operators or take user funds.
    function test_operator_cannot_withdraw_or_escalate() public {
        usdg.mint(address(relay), 5e6);
        vm.deal(address(relay), 1 ether);
        vm.startPrank(op);
        vm.expectRevert(RhKeeperRelay.Unauthorized.selector);
        relay.withdraw(address(usdg), op, 5e6);
        vm.expectRevert(RhKeeperRelay.Unauthorized.selector);
        relay.withdraw(address(0), op, 1 ether);
        vm.expectRevert(RhKeeperRelay.Unauthorized.selector);
        relay.setOperator(stranger, true);
        vm.expectRevert(RhKeeperRelay.Unauthorized.selector);
        relay.transferOwnership(op);
        vm.stopPrank();
        vm.prank(stranger);
        vm.expectRevert(RhKeeperRelay.Unauthorized.selector);
        relay.buyMany(new RhKeeperRelay.Buy[](0));
        vm.prank(relayOwner);
        relay.withdraw(address(usdg), relayOwner, 5e6);
        assertEq(usdg.balanceOf(relayOwner), 5e6);
    }

    /// The guardian switching the relay off as a keeper stops it at once (the factory checks msg.sender = relay).
    function test_guardian_switches_the_relay_off() public {
        vm.prank(guardian);
        route.setKeeper(address(relay), false);
        (SellOrder memory o, address box, bytes memory r) = _sell(1e18);
        bytes memory m = _releaseMsg(box, 1e18);
        vm.prank(op);
        (bool sold,) = relay.processAndSell("", m, o, DELTA_ID, r, 0);
        assertFalse(sold, "NotKeeper inside the try: the delivery stands, the sale does not happen");
    }
}
