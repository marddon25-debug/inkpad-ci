// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {StockRouteBase} from "./StockRouteBase.sol";
import {MockHypMailbox} from "./StockRouteMocks.sol";
import {RhStockRoute} from "../../src/stockroute/RhStockRoute.sol";
import {
    BuyOrder,
    SellOrder,
    KIND_BUY,
    KIND_SELL,
    KIND_HOME,
    ACTION_PAY_TO_EVM
} from "../../src/stockroute/lib/Types.sol";

/// v12 HypERC20Collateral surface beyond what RhStockRoute uses (selectors present in the pinned bytecode).
interface IV12Collateral {
    function rebalance(uint32, uint256, address) external payable;
    function approveTokenForBridge(address, address) external;
    function addBridge(uint32, address) external;
    function removeBridge(uint32, address) external;
    function setRecipient(uint32, bytes32) external;
    function removeRecipient(uint32) external;
    function removeRebalancer(address) external;
    function unenrollRemoteRouter(uint32) external;
    function enrollRemoteRouters(uint32[] calldata, bytes32[] calldata) external;
    function setDestinationGas(uint32, uint256) external;
    function initialize(address, address, address) external;
    function allowedRebalancers() external view returns (address[] memory);
    function deposit(uint256, address) external returns (uint256);
    function redeem(uint256, address, address) external returns (uint256);
    function withdraw(uint256, address, address) external returns (uint256);
    function maxWithdraw(address) external view returns (uint256);
    function balanceOf(address) external view returns (uint256);
    function totalAssets() external view returns (uint256);
}

/// Reviewer B (cross-chain message security). `test_B_F*` reproduced findings and FAILED on the code they were
/// written against; after the fixes (pending rescue pauses the exits; a veto restores the box's seq) they are
/// regression tests and pass. The preempting call is now made with a low-level call, because it reverts
/// (RescuePending) instead of succeeding. `test_B_ok_*` are coverage probes that pass (checked and found sound).
contract ReviewBTest is StockRouteBase {
    struct GasCfg {
        uint32 domain;
        uint256 gas;
    }

    function _payBody(uint8 kind, bytes memory order, address payTo, uint64 seq) internal pure returns (bytes memory) {
        return abi.encode(kind, order, ACTION_PAY_TO_EVM, payTo, bytes32(0), address(0), uint256(0), uint64(0), seq);
    }

    // ───────────────────────── F1: a pending rescue is preempted by the permissionless exits ─────────────────────────
    // The rescue exists for a dead Robinhood -> Starknet lane (design B9, D1). refundBuy / returnSell / flushHome are
    // permissionless and push the box's value into exactly that lane, even while the user's rescue is pending.
    // refundBuy even PAYS the caller the order's keeper fee for doing it.

    function test_B_F1_paid_refund_preempts_a_pending_buy_rescue() public {
        BuyOrder memory o = _buyOrder(10e6);
        address box = route.buyBoxOf(o);
        _fund(box, 40e6);
        vm.warp(o.deadline + 1);
        address payTo = makeAddr("usersEvmWallet");
        mailbox.inbound(SN, USER, address(route), _payBody(KIND_BUY, abi.encode(o), payTo, 1)); // accepted, pending
        (,,,,,,, uint64 nb, bool vetoed) = route.rescueOf(box);
        assertGt(nb, 0);
        assertFalse(vetoed);

        uint256 r0 = usdg.balanceOf(usdgRouter);
        vm.prank(stranger); // any MEV bot
        (bool ok,) = address(route).call{value: FEE}(abi.encodeCall(RhStockRoute.refundBuy, (o)));
        assertFalse(ok, "fixed: refundBuy reverts while the rescue is pending");
        emit log_named_uint("stranger was paid for it (USDG units)", usdg.balanceOf(stranger));
        emit log_named_uint("USDG pushed into the RH->SN lane", usdg.balanceOf(usdgRouter) - r0);

        vm.warp(nb);
        route.executeRescue(KIND_BUY, abi.encode(o), new address[](0));
        assertEq(usdg.balanceOf(payTo), 40e6, "F1: pending buy rescue preempted, value sent into the lane it avoids");
    }

    function test_B_F1b_free_returnSell_preempts_a_pending_stock_rescue() public {
        nvda.mint(nvdaRouter, 5e18); // earlier buys locked in the router
        SellOrder memory o = _sellOrder(1e18, 1, 1);
        address box = route.sellBoxOf(o);
        _release(SN_NVDA, nvdaRouter, box, 1e18); // S- burned, real stock in the sell box, sale never happened
        vm.warp(o.deadline + 1);
        address payTo = makeAddr("usersEvmWallet");
        mailbox.inbound(SN, USER, address(route), _payBody(KIND_SELL, abi.encode(o), payTo, 1));

        vm.prank(stranger);
        (bool ok,) = address(route).call{value: FEE}(abi.encodeCall(RhStockRoute.returnSell, (o)));
        assertFalse(ok, "fixed: returnSell reverts while the rescue is pending");

        vm.warp(vm.getBlockTimestamp() + 2 hours);
        route.executeRescue(KIND_SELL, abi.encode(o), new address[](0));
        assertEq(nvda.balanceOf(payTo), 1e18, "F1b: pending stock rescue preempted by returnSell");
    }

    function test_B_F1c_flushHome_preempts_a_pending_home_rescue() public {
        address home = route.homeBoxOf(USER);
        usdg.mint(home, 12e6); // a Layerswap refund
        address payTo = makeAddr("usersEvmWallet");
        mailbox.inbound(SN, USER, address(route), _payBody(KIND_HOME, abi.encode(USER), payTo, 1));

        vm.prank(stranger);
        (bool ok,) = address(route).call{value: FEE}(abi.encodeCall(RhStockRoute.flushHome, (USER, address(usdg))));
        assertFalse(ok, "fixed: flushHome reverts while the rescue is pending");

        vm.warp(vm.getBlockTimestamp() + 2 hours);
        route.executeRescue(KIND_HOME, abi.encode(USER), new address[](0));
        assertEq(usdg.balanceOf(payTo), 12e6, "F1c: pending home rescue preempted by flushHome");
    }

    // ───────────────────────── F2: a vetoed forged request with seq = 2^64-1 is a permanent veto ─────────────────────────
    // Design R1: a forged rescue (validator compromise) is vetoed and "the user re-requests". rescueSeq is written on
    // acceptance and never rolled back by the veto, so a forged seq of type(uint64).max locks the user out for good.

    function test_B_F2_vetoed_max_seq_request_locks_the_user_out_forever() public {
        BuyOrder memory o = _buyOrder(10e6);
        address box = route.buyBoxOf(o);
        _fund(box, 40e6);
        vm.warp(o.deadline + 1);
        mailbox.inbound(SN, USER, address(route), _payBody(KIND_BUY, abi.encode(o), makeAddr("attacker"), type(uint64).max));
        vm.prank(guardian);
        route.vetoRescue(box); // the watchdog caught it, as designed

        address payTo = makeAddr("usersEvmWallet");
        bytes memory again =
            mailbox.messageFrom(SN, USER, address(route), _payBody(KIND_BUY, abi.encode(o), payTo, uint64(vm.getBlockTimestamp() * 1000)));
        (bool ok,) = address(mailbox).call(abi.encodeCall(MockHypMailbox.process, ("", again)));
        assertTrue(ok, "F2: after the veto the user can never re-request (rescueSeq stuck at 2^64-1)");
    }

    // ───────────────────────── probes that pass (sound) ─────────────────────────

    /// Every v12 admin / collateral-moving entry point beyond the ones the existing suite probes is dead after renounce.
    function test_B_ok_every_v12_movement_and_admin_path_is_dead_after_renounce() public {
        nvda.mint(nvdaRouter, 10e18);
        GasCfg[] memory g = new GasCfg[](1);
        g[0] = GasCfg(SN, 1);
        uint32[] memory ds = new uint32[](1);
        ds[0] = 1;
        bytes32[] memory rs = new bytes32[](1);
        rs[0] = bytes32(uint256(666));
        bytes[] memory calls = new bytes[](12);
        calls[0] = abi.encodeCall(IV12Collateral.rebalance, (SN, 1e18, stranger));
        calls[1] = abi.encodeCall(IV12Collateral.approveTokenForBridge, (address(nvda), stranger));
        calls[2] = abi.encodeCall(IV12Collateral.addBridge, (SN, stranger));
        calls[3] = abi.encodeCall(IV12Collateral.setRecipient, (SN, bytes32(uint256(666))));
        calls[4] = abi.encodeCall(IV12Collateral.removeRecipient, (SN));
        calls[5] = abi.encodeCall(IV12Collateral.unenrollRemoteRouter, (SN));
        calls[6] = abi.encodeCall(IV12Collateral.enrollRemoteRouters, (ds, rs));
        calls[7] = abi.encodeCall(IV12Collateral.setDestinationGas, (SN, 1));
        calls[8] = abi.encodeWithSelector(bytes4(0xb1bd6436), g);
        calls[9] = abi.encodeCall(IV12Collateral.initialize, (address(0), stranger, stranger));
        calls[10] = abi.encodeCall(IV12Collateral.removeBridge, (SN, stranger));
        calls[11] = abi.encodeCall(IV12Collateral.removeRebalancer, (stranger));
        address[4] memory who = [owner, address(route), stranger, address(guard)];
        for (uint256 i; i < calls.length; ++i) {
            for (uint256 j; j < who.length; ++j) {
                vm.prank(who[j]);
                (bool ok,) = nvdaRouter.call(calls[i]);
                assertFalse(ok, "renounced v12 router accepted a privileged call");
            }
        }
        assertEq(IV12Collateral(nvdaRouter).allowedRebalancers().length, 0);
        assertEq(nvda.balanceOf(nvdaRouter), 10e18);
    }

    /// The v12 router is also an ERC-4626 LP vault: an LP can never withdraw backing collateral.
    function test_B_ok_lp_vault_cannot_reach_backing() public {
        nvda.mint(nvdaRouter, 10e18); // backing for S-NVDA
        nvda.mint(stranger, 3e18);
        vm.startPrank(stranger);
        nvda.approve(nvdaRouter, type(uint256).max);
        vm.expectRevert();
        IV12Collateral(nvdaRouter).withdraw(1, stranger, stranger); // no shares
        IV12Collateral(nvdaRouter).deposit(1, stranger);
        assertLe(IV12Collateral(nvdaRouter).maxWithdraw(stranger), 1);
        IV12Collateral(nvdaRouter).deposit(2e18, stranger);
        uint256 sh = IV12Collateral(nvdaRouter).balanceOf(stranger);
        IV12Collateral(nvdaRouter).redeem(sh, stranger, stranger);
        vm.stopPrank();
        assertLe(nvda.balanceOf(stranger), 3e18, "LP took more than it put in");
        assertGe(route.backing(address(nvda)), 10e18, "backing shrank");
    }

    /// Rescue messages to the factory never touch a router bucket; a release consumes only its own router's bucket.
    function test_B_ok_buckets_are_per_router_and_factory_messages_are_free() public {
        nvda.mint(nvdaRouter, 50e18);
        uint256 u0 = guard.available(usdgRouter);
        uint256 n0 = guard.available(nvdaRouter);
        mailbox.inbound(SN, USER, address(route), _payBody(KIND_HOME, abi.encode(USER), stranger, 1));
        assertEq(guard.available(usdgRouter), u0);
        assertEq(guard.available(nvdaRouter), n0);
        _release(SN_NVDA, nvdaRouter, makeAddr("box"), 7e18);
        assertEq(guard.available(nvdaRouter), n0 - 7e18);
        assertEq(guard.available(usdgRouter), u0);
    }
}
