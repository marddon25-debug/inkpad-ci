// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {StockRouteBase} from "./StockRouteBase.sol";
import {RhStockRoute} from "../../src/stockroute/RhStockRoute.sol";
import {RhBoxBase} from "../../src/stockroute/RhBoxBase.sol";
import {RhBuyBox} from "../../src/stockroute/RhBuyBox.sol";
import {BuyOrder, SellOrder, Venue, VENUE_KYBER, IHypCollateral, SN_DOMAIN} from "../../src/stockroute/lib/Types.sol";

/// The §5.8 invariants that had no direct test yet: I3 (one order, at most once), I5 (felt bounds on every path),
/// I8 (no admin power over recipients, routers, ISMs or hooks) and byte-level mutation of real-shaped Kyber calldata.
contract RhStockRouteFuzzTest is StockRouteBase {
    uint256 constant FELT_BOUND = 1 << 251;

    // ───────────────────────────── I5: felt bounds ─────────────────────────────

    function testFuzz_I5_buy_box_refuses_non_felt_users_before_any_transfer(uint256 u) public {
        bool feltOk = u != 0 && u < FELT_BOUND;
        BuyOrder memory o = _buyOrder(10e6);
        o.snUser = bytes32(u);
        address box = route.buyBoxOf(o);
        _fund(box, 10e6);
        uint256 amountIn = _amountIn(o, 10e6);
        bytes memory r = _kyberRoute(address(usdg), address(nvda), amountIn, box);
        vm.prank(keeperA);
        if (!feltOk) vm.expectRevert(RhBoxBase.BadOrder.selector);
        route.openAndBuy{value: FEE}(o, KYBER_ID, amountIn, r);
        if (!feltOk) {
            assertEq(usdg.balanceOf(box), 10e6, "nothing moved");
            vm.warp(o.deadline + GRACE + 1);
            vm.prank(stranger);
            vm.expectRevert(RhBoxBase.BadOrder.selector);
            route.refundBuy{value: FEE}(o);
        } else {
            (, bytes32 to,) = _lastWarp();
            assertEq(to, bytes32(u));
        }
    }

    function testFuzz_I5_sell_box_and_home_box_refuse_non_felt_users(uint256 u) public {
        vm.assume(u == 0 || u >= FELT_BOUND);
        SellOrder memory o = _sellOrder(1e18, 99e6, 98e6);
        o.snUser = bytes32(u);
        address box = route.sellBoxOf(o);
        nvda.mint(box, 1e18);
        vm.prank(keeperA);
        vm.expectRevert(RhBoxBase.BadOrder.selector);
        route.openAndSell(o, DELTA_ID, _genericRoute(address(nvda), address(usdg), 1e18, 100e6, box));
        vm.expectRevert(RhStockRoute.BadRescue.selector);
        route.flushHome{value: FEE}(bytes32(u), address(usdg));
        assertEq(nvda.balanceOf(box), 1e18);
    }

    // ───────────────────────────── I3: one order, at most once ─────────────────────────────

    function test_I3_a_bought_box_never_buys_or_refunds_again_and_only_sweep_moves_value() public {
        BuyOrder memory o = _buyOrder(10e6);
        address box = route.buyBoxOf(o);
        _fund(box, 10e6);
        _buy(o);
        _fund(box, 3e6); // a late delivery
        uint256 amountIn = _amountIn(o, 3e6);
        bytes memory r = _kyberRoute(address(usdg), address(nvda), amountIn, box);
        vm.prank(keeperA);
        vm.expectRevert(RhBoxBase.Done.selector);
        route.openAndBuy{value: FEE}(o, KYBER_ID, amountIn, r);
        vm.warp(o.deadline + GRACE + 1);
        vm.prank(stranger);
        vm.expectRevert(RhBoxBase.Done.selector);
        route.refundBuy{value: FEE}(o);
        vm.prank(stranger);
        route.sweepBuy{value: FEE}(o, address(usdg));
        (address from, bytes32 to, uint256 amt) = _lastWarp();
        assertEq(from, usdgRouter);
        assertEq(to, USER);
        assertEq(amt, 3e6 - o.keeperFee, "a late delivery goes home minus the sweeper's keeper fee (audit M-2)");
        assertEq(usdg.balanceOf(box), 0);
    }

    function test_I3_a_sold_box_never_sells_again() public {
        nvda.mint(nvdaRouter, 10e18);
        SellOrder memory o = _sellOrder(1e18, 99e6, 98e6);
        address box = route.sellBoxOf(o);
        _release(SN_NVDA, nvdaRouter, box, 1e18);
        vm.prank(keeperA);
        route.openAndSell(o, DELTA_ID, _genericRoute(address(nvda), address(usdg), 1e18, 100e6, box));
        _release(SN_NVDA, nvdaRouter, box, 1e18); // a second release to the same box
        vm.prank(keeperA);
        vm.expectRevert(RhBoxBase.Done.selector);
        route.openAndSell(o, DELTA_ID, _genericRoute(address(nvda), address(usdg), 1e18, 100e6, box));
        assertEq(depository.count(), 1, "one deposit per order");
    }

    function test_I3_a_box_acts_only_on_its_own_order_hash() public {
        BuyOrder memory o = _buyOrder(10e6);
        address box = route.buyBoxOf(o);
        _fund(box, 10e6);
        BuyOrder memory other = _buyOrder(10e6); // a copy (memory structs alias on assignment)
        other.minRate = 1; // same box address is impossible: a different order is a different box
        assertTrue(route.buyBoxOf(other) != box);
        _buy(o); // the clone now exists; nobody but the factory can drive it
        vm.prank(route.owner());
        vm.expectRevert(RhBoxBase.OnlyFactory.selector);
        address[] memory toks = new address[](1);
        toks[0] = address(usdg);
        RhBoxBase(payable(box)).rescueTo(toks, stranger);
    }

    // ───────────────────────────── I8: no admin power over who gets paid or how messages are checked ──────────────

    function test_I8_no_admin_call_moves_a_box_a_router_an_ism_or_a_hook() public {
        BuyOrder memory o = _buyOrder(10e6);
        SellOrder memory so = _sellOrder(1e18, 99e6, 98e6);
        address buyBox = route.buyBoxOf(o);
        address sellBox = route.sellBoxOf(so);
        address home = route.homeBoxOf(USER);
        IHypCollateral c = IHypCollateral(nvdaRouter);
        address ism = c.interchainSecurityModule();
        bytes32 snRouter = c.routers(SN_DOMAIN);

        // everything the owner and the guardian can do
        vm.startPrank(owner);
        route.setKeeper(stranger, true);
        route.addVenue(9, Venue(address(kyber), address(kyber), VENUE_KYBER, true));
        route.addLane(1, type(RhBuyBox).creationCode, "");
        route.setLane(1, true);
        route.setMaxLsDeposit(1e6);
        route.setGuardian(makeAddr("guardian2"));
        vm.expectRevert(RhStockRoute.RouteExists.selector);
        route.deployRoute(address(nvda), SN_TSLA, collateralCode, address(0), 1, 1 hours);
        guard.tighten(nvdaRouter, 1);
        vm.stopPrank();

        assertEq(route.buyBoxOf(o), buyBox);
        assertEq(route.sellBoxOf(so), sellBox);
        assertEq(route.homeBoxOf(USER), home);
        assertEq(route.routeOf(address(nvda)), nvdaRouter);
        assertEq(c.interchainSecurityModule(), ism);
        assertEq(c.routers(SN_DOMAIN), snRouter);
        assertEq(c.owner(), address(0));

        // the collateral router itself has no owner left to call its setters
        bytes[6] memory calls = [
            abi.encodeWithSignature("setInterchainSecurityModule(address)", stranger),
            abi.encodeWithSignature("setHook(address)", stranger),
            abi.encodeWithSignature("enrollRemoteRouter(uint32,bytes32)", SN_DOMAIN, bytes32(uint256(1))),
            abi.encodeWithSignature("transferOwnership(address)", owner),
            abi.encodeWithSignature("addRebalancer(address)", owner),
            abi.encodeWithSignature("setDestinationGas(uint32,uint256)", SN_DOMAIN, 1)
        ];
        address[3] memory who = [owner, guardian, address(route)];
        for (uint256 w; w < who.length; ++w) {
            for (uint256 i; i < calls.length; ++i) {
                vm.prank(who[w]);
                (bool ok,) = nvdaRouter.call(calls[i]);
                assertFalse(ok, "a collateral setter worked");
            }
        }
        assertEq(c.interchainSecurityModule(), ism);
        assertEq(c.routers(SN_DOMAIN), snRouter);
    }

    // ───────────────────────────── Kyber calldata: byte-level mutation ─────────────────────────────

    /// Flip any byte of a real-shaped Kyber `swap` call. The box either refuses, or the user still gets at least the
    /// floor on Starknet and nobody but the fee recipient and the keeper (each within the order) receives USDG.
    function testFuzz_kyber_calldata_byte_mutation_never_hurts_the_user(uint256 idx, uint8 x) public {
        vm.assume(x != 0);
        BuyOrder memory o = _buyOrder(10e6);
        o.feeBps = 30;
        address box = route.buyBoxOf(o);
        _fund(box, 10e6);
        uint256 amountIn = _amountIn(o, 10e6);
        bytes memory r = _kyberRoute(address(usdg), address(nvda), amountIn, box);
        idx = bound(idx, 0, r.length - 1);
        r[idx] = bytes1(uint8(r[idx]) ^ x);

        uint256 fee0 = usdg.balanceOf(feeTo);
        uint256 k0 = usdg.balanceOf(keeperA);
        uint256 s0 = usdg.balanceOf(stranger);
        uint256 n = mailbox.sentCount();
        vm.prank(keeperA);
        try route.openAndBuy{value: FEE}(o, KYBER_ID, amountIn, r) {
            assertEq(mailbox.sentCount(), n + 1);
            (address from, bytes32 to, uint256 amt) = _lastWarp();
            assertEq(from, nvdaRouter);
            assertEq(to, USER);
            assertGe(amt, amountIn * o.minRate / 1e18, "below the floor");
            assertLe(usdg.balanceOf(feeTo) - fee0, amountIn * o.feeBps / 10_000);
            assertLe(usdg.balanceOf(keeperA) - k0, o.keeperFee);
            assertEq(usdg.balanceOf(stranger), s0);
            assertEq(usdg.allowance(box, address(kyber)), 0);
        } catch {
            assertEq(usdg.balanceOf(box), 10e6, "a refused fill moved nothing");
        }
    }
}
