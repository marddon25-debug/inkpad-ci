// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {StockRouteBase} from "./StockRouteBase.sol";
import {RhStockRoute} from "../../src/stockroute/RhStockRoute.sol";
import {SStockGuardIsm} from "../../src/stockroute/SStockGuardIsm.sol";
import {RhBoxBase} from "../../src/stockroute/RhBoxBase.sol";
import {RhBuyBox} from "../../src/stockroute/RhBuyBox.sol";
import {RhSellBox} from "../../src/stockroute/RhSellBox.sol";
import {RhHomeBox} from "../../src/stockroute/RhHomeBox.sol";
import {KyberCheck} from "../../src/stockroute/lib/KyberCheck.sol";
import {
    BuyOrder,
    SellOrder,
    Venue,
    VENUE_KYBER,
    VENUE_GENERIC,
    KIND_BUY,
    KIND_SELL,
    KIND_HOME,
    ACTION_PAY_TO_EVM,
    ACTION_LAYERSWAP,
    IHypCollateral
} from "../../src/stockroute/lib/Types.sol";
import {MockHypMailbox, MockToken, MockDepository, EthRejecter} from "./StockRouteMocks.sol";

interface IOwnableRouter {
    function setInterchainSecurityModule(address) external;
    function setHook(address) external;
    function enrollRemoteRouter(uint32, bytes32) external;
    function setFeeRecipient(address) external;
    function addRebalancer(address) external;
    function rebalance(uint32, uint256, address) external payable;
    function transferOwnership(address) external;
}

/// T-F1..T-F9 on the local world (real pinned collateral bytecode, mailbox stand-in).
contract RhStockRouteTest is StockRouteBase {
    // ───────────────────────────── deploy-time wiring (T-F9) ─────────────────────────────

    function test_deployRoute_pins_code_ism_router_and_renounces() public view {
        IHypCollateral c = IHypCollateral(nvdaRouter);
        assertEq(route.routeOf(address(nvda)), nvdaRouter);
        assertTrue(route.isRouter(nvdaRouter));
        assertEq(nvdaRouter, route.routerAddress(collateralCode, address(nvda)), "CREATE2 address is predictable");
        assertEq(c.owner(), address(0));
        assertEq(c.interchainSecurityModule(), address(guard));
        assertEq(c.hook(), address(0));
        assertEq(c.routers(SN), SN_NVDA);
        assertEq(c.destinationGas(SN), 64_000);
        assertEq(c.wrappedToken(), address(nvda));
        assertEq(c.feeRecipient(), address(0));
        assertEq(c.mailbox(), address(mailbox));
        assertEq(c.totalAssets(), 0);
        assertTrue(guard.registered(nvdaRouter));
        assertEq(guard.available(nvdaRouter), 100e18);
        assertEq(route.interchainSecurityModule(), address(guard));
        assertEq(guard.FACTORY(), address(route));
    }

    function test_renounced_router_admin_functions_are_dead() public {
        bytes[] memory calls = new bytes[](6);
        calls[0] = abi.encodeCall(IOwnableRouter.setInterchainSecurityModule, (address(defaultIsm)));
        calls[1] = abi.encodeCall(IOwnableRouter.setHook, (address(defaultIsm)));
        calls[2] = abi.encodeCall(IOwnableRouter.enrollRemoteRouter, (SN, bytes32(uint256(666))));
        calls[3] = abi.encodeCall(IOwnableRouter.setFeeRecipient, (stranger));
        calls[4] = abi.encodeCall(IOwnableRouter.addRebalancer, (stranger));
        calls[5] = abi.encodeCall(IOwnableRouter.transferOwnership, (stranger));
        address[3] memory who = [owner, address(route), stranger];
        for (uint256 i; i < calls.length; ++i) {
            for (uint256 j; j < who.length; ++j) {
                vm.prank(who[j]);
                (bool ok,) = nvdaRouter.call(calls[i]);
                assertFalse(ok, "renounced router accepted an admin call");
            }
        }
    }

    function test_deployRoute_guards() public {
        MockToken aapl = new MockToken("Apple", "AAPL", 18);
        vm.prank(stranger);
        vm.expectRevert(RhStockRoute.Unauthorized.selector);
        route.deployRoute(address(aapl), SN_TSLA, collateralCode, address(0), 1e18, 1 hours);
        bytes memory wrong = bytes.concat(collateralCode, hex"00");
        vm.startPrank(owner);
        vm.expectRevert(RhStockRoute.WrongCode.selector);
        route.deployRoute(address(aapl), SN_TSLA, wrong, address(0), 1e18, 1 hours);
        vm.expectRevert(RhStockRoute.RouteExists.selector);
        route.deployRoute(address(nvda), SN_TSLA, collateralCode, address(0), 1e18, 1 hours);
        vm.expectRevert(RhStockRoute.BadConfig.selector);
        route.deployRoute(address(aapl), bytes32(0), collateralCode, address(0), 1e18, 1 hours);
        vm.expectRevert(RhStockRoute.BadConfig.selector);
        route.deployRoute(address(aapl), bytes32(uint256(2 ** 251)), collateralCode, address(0), 1e18, 1 hours);
        vm.expectRevert(RhStockRoute.BadConfig.selector);
        route.deployRoute(makeAddr("eoa"), SN_TSLA, collateralCode, address(0), 1e18, 1 hours);
        vm.expectRevert(RhStockRoute.BadConfig.selector);
        route.deployRoute(address(kyber), SN_TSLA, collateralCode, address(0), 1e18, 1 hours); // a venue target
        vm.expectRevert(RhStockRoute.BadConfig.selector);
        route.deployRoute(address(aapl), SN_TSLA, collateralCode, makeAddr("eoaHook"), 1e18, 1 hours);
        vm.stopPrank();
    }

    function test_constructor_bounds() public {
        RhStockRoute.Config memory c = _config(100);
        c.maxFeeBps = 1_001;
        vm.expectRevert(RhStockRoute.BadConfig.selector);
        new RhStockRoute(c);
        c = _config(100);
        c.feeRecipient = address(0);
        vm.expectRevert(RhStockRoute.BadConfig.selector);
        new RhStockRoute(c);
        c = _config(0);
        c.feeRecipient = address(0); // fee 0 forever: no recipient needed
        new RhStockRoute(c);
        c = _config(100);
        c.rescueDelay = 10 minutes;
        vm.expectRevert(RhStockRoute.BadConfig.selector);
        new RhStockRoute(c);
        c = _config(100);
        c.rescueDelay = 6 hours;
        vm.expectRevert(RhStockRoute.BadConfig.selector);
        new RhStockRoute(c);
        c = _config(100);
        c.lsDepository = makeAddr("noCode");
        vm.expectRevert(RhStockRoute.BadConfig.selector);
        new RhStockRoute(c);
        c = _config(100);
        c.maxKeeperFee = 10e6 + 1;
        vm.expectRevert(RhStockRoute.BadConfig.selector);
        new RhStockRoute(c);
    }

    function test_admin_roles() public {
        address k2 = makeAddr("k2");
        vm.prank(guardian);
        vm.expectRevert(RhStockRoute.Unauthorized.selector);
        route.setKeeper(k2, true);
        vm.prank(guardian);
        route.setKeeper(keeperA, false); // guardian: off only
        assertFalse(route.keeper(keeperA));
        vm.prank(owner);
        route.setKeeper(keeperA, true);
        vm.prank(guardian);
        route.disableVenue(KYBER_ID);
        assertFalse(route.venue(KYBER_ID).enabled);
        vm.prank(stranger);
        vm.expectRevert(RhStockRoute.Unauthorized.selector);
        route.disableVenue(DELTA_ID);
        vm.prank(owner);
        route.transferOwnership(stranger);
        vm.prank(stranger);
        route.acceptOwnership();
        assertEq(route.owner(), stranger);
    }

    function test_addVenue_refuses_tokens_routers_and_core_contracts() public {
        address[8] memory bad =
            [address(usdg), address(nvda), nvdaRouter, address(mailbox), address(route), address(guard), address(depository), makeAddr("eoa")];
        vm.startPrank(owner);
        for (uint256 i; i < bad.length; ++i) {
            vm.expectRevert(RhStockRoute.BadVenue.selector);
            route.addVenue(uint8(10 + i), Venue(bad[i], bad[i], VENUE_KYBER, true));
            vm.expectRevert(RhStockRoute.BadVenue.selector);
            route.addVenue(uint8(10 + i), Venue(address(generic), bad[i], VENUE_KYBER, true));
        }
        vm.expectRevert(RhStockRoute.BadVenue.selector);
        route.addVenue(KYBER_ID, Venue(address(generic), address(generic), VENUE_KYBER, true)); // ids are add-only
        vm.expectRevert(RhStockRoute.BadVenue.selector);
        route.addVenue(30, Venue(address(generic), address(generic), 3, true)); // unknown kind
        vm.stopPrank();
        address impl = route.BUY_IMPL();
        vm.prank(owner);
        vm.expectRevert(RhStockRoute.BadVenue.selector);
        route.addVenue(31, Venue(impl, impl, VENUE_KYBER, true));
    }

    function test_boxes_answer_only_the_factory_and_the_implementation_is_locked() public {
        BuyOrder memory o = _buyOrder(10e6);
        _fund(route.buyBoxOf(o), 10e6);
        vm.warp(o.deadline + GRACE + 1);
        vm.prank(stranger);
        route.refundBuy{value: FEE}(o); // opens the box
        address box = route.buyBoxOf(o);
        vm.prank(stranger);
        vm.expectRevert(RhBoxBase.OnlyFactory.selector);
        RhBuyBox(payable(box)).refund(o, stranger, usdgRouter);
        vm.prank(stranger);
        vm.expectRevert(RhBoxBase.OnlyFactory.selector);
        RhBoxBase(payable(box)).rescueTo(new address[](0), stranger);
        address impl = route.BUY_IMPL();
        vm.prank(address(route));
        vm.expectRevert(RhBoxBase.Done.selector);
        RhBoxBase(payable(impl)).init(bytes32(uint256(7)));
        vm.prank(address(route));
        vm.expectRevert(RhBoxBase.Done.selector);
        RhBoxBase(payable(box)).init(bytes32(uint256(7)));
    }

    function test_parity_vectors_for_the_ts_library() public view {
        BuyOrder memory b = BuyOrder({
            snUser: bytes32(uint256(0x1234)),
            stock: 0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC,
            minIn: 49_750_000,
            minRate: 7_462_686_567_164_179_104_477_611_940,
            keeperFee: 250_000,
            feeBps: 0,
            deadline: 1_800_001_800,
            salt: bytes32(uint256(0xabcdef)),
            lane: 0
        });
        // cast keccak $(cast abi-encode "f((bytes32,address,uint256,uint256,uint256,uint16,uint64,bytes32,uint8))" "(...)")
        assertEq(route.buyHash(b), 0xa682b8c61c083f0b64e495ce0ee5f8c4d64f67981580babc8b16707fb3cf8e98);
        // cast keccak $(cast concat-hex $(cast from-utf8 home) 0x00..1234)
        assertEq(route.homeSalt(bytes32(uint256(0x1234))), 0x5f07add0921845136cf4ac70a92496d01887f780392bf1281253fb31677de603);
    }

    // ───────────────────────────── buy (T-F1, T-F2, T-F4) ─────────────────────────────

    function test_buy_happy_path_one_transaction() public {
        BuyOrder memory o = _buyOrder(49_750_000);
        address box = route.buyBoxOf(o);
        assertEq(box.code.length, 0, "counterfactual box");
        _fund(box, 50e6); // Layerswap pays the empty address
        uint256 amountIn = 50e6 - o.keeperFee;
        uint256 n0 = mailbox.sentCount();
        uint256 eth0 = keeperA.balance;
        vm.prank(keeperA);
        (address opened, bytes32 id) =
            route.openAndBuy{value: FEE + 1 ether}(o, KYBER_ID, amountIn, _kyberRoute(address(usdg), address(nvda), amountIn, box));
        assertEq(opened, box);
        assertTrue(id != bytes32(0));
        assertEq(mailbox.sentCount(), n0 + 1);
        (address from, bytes32 to, uint256 amount) = _lastWarp();
        assertEq(from, nvdaRouter);
        assertEq(to, USER);
        assertEq(amount, amountIn * PAR / 1e18);
        assertEq(mailbox.lastSent().recipient, SN_NVDA);
        assertEq(nvda.balanceOf(nvdaRouter), amount, "stock locked as collateral");
        assertEq(usdg.balanceOf(keeperA), 250_000);
        assertEq(usdg.balanceOf(box), 0);
        assertEq(nvda.balanceOf(box), 0);
        assertEq(RhBuyBox(payable(box)).state(), 1);
        assertEq(keeperA.balance, eth0 - FEE, "only the Hyperlane fee was spent; the overpayment came back");
        _assertNoAllowances(box);
    }

    function test_buy_with_platform_fee_and_generic_venue() public {
        BuyOrder memory o = _buyOrder(10e6);
        o.feeBps = 100;
        address box = route.buyBoxOf(o);
        _fund(box, 100e6);
        uint256 amountIn = _amountIn(o, 100e6); // fee is on the swapped amount
        uint256 fee = amountIn / 100;
        uint256 out = amountIn * PAR / 1e18;
        vm.prank(keeperA);
        route.openAndBuy{value: FEE}(o, DELTA_ID, amountIn, _genericRoute(address(usdg), address(nvda), amountIn, out, box));
        assertEq(usdg.balanceOf(feeTo), fee);
        (,, uint256 amount) = _lastWarp();
        assertEq(amount, out);
    }

    function test_buy_delivers_donated_stock_too() public {
        BuyOrder memory o = _buyOrder(10e6);
        address box = route.buyBoxOf(o);
        _fund(box, 20e6);
        nvda.mint(box, 3e18);
        (box,) = _buy(o);
        (,, uint256 amount) = _lastWarp();
        assertEq(amount, (20e6 - o.keeperFee) * PAR / 1e18 + 3e18);
    }

    function test_buy_floor_and_minIn() public {
        BuyOrder memory o = _buyOrder(49e6);
        address box = route.buyBoxOf(o);
        _fund(box, 48e6);
        bytes memory r = _kyberRoute(address(usdg), address(nvda), 48e6 - o.keeperFee, box);
        vm.prank(keeperA);
        vm.expectRevert(abi.encodeWithSelector(RhBoxBase.Short.selector, 48e6, 49e6));
        route.openAndBuy{value: FEE}(o, KYBER_ID, 48e6 - o.keeperFee, r);
        _fund(box, 2e6);
        kyber.setPayBps(9_940); // 0.6% short of par: below the 0.5% floor
        uint256 amountIn = 50e6 - o.keeperFee;
        r = _kyberRoute(address(usdg), address(nvda), amountIn, box);
        uint256 got = amountIn * PAR / 1e18 * 9_940 / 10_000;
        vm.prank(keeperA);
        vm.expectRevert(abi.encodeWithSelector(RhBoxBase.Slippage.selector, got, amountIn * o.minRate / 1e18));
        route.openAndBuy{value: FEE}(o, KYBER_ID, amountIn, r);
        assertEq(usdg.balanceOf(box), 50e6, "a failed buy leaves the USDG in the box");
        kyber.setPayBps(9_960); // within the floor
        vm.prank(keeperA);
        route.openAndBuy{value: FEE}(o, KYBER_ID, amountIn, r);
        vm.prank(keeperA);
        vm.expectRevert(RhBoxBase.Done.selector);
        route.openAndBuy{value: FEE}(o, KYBER_ID, amountIn, r);
    }

    function test_buy_rejects_bad_orders() public {
        BuyOrder[6] memory bad;
        for (uint256 i; i < 6; ++i) {
            bad[i] = _buyOrder(1e6);
            bad[i].salt = bytes32(i);
        }
        bad[0].snUser = bytes32(0);
        bad[1].snUser = bytes32(uint256(2 ** 251));
        bad[2].feeBps = 101; // over MAX_FEE_BPS (100)
        bad[3].keeperFee = 1e6 + 1; // over MAX_KEEPER_FEE
        bad[4].minRate = 0;
        bad[5].stock = address(usdg);
        for (uint256 i; i < 6; ++i) {
            address box = route.buyBoxOf(bad[i]);
            _fund(box, 10e6);
            bytes memory r = _kyberRoute(address(usdg), bad[i].stock, 10e6 - bad[i].keeperFee, box);
            vm.prank(keeperA);
            vm.expectRevert(); // BadOrder (or NoRoute for USDG->USDG, which has a route: BadOrder)
            route.openAndBuy{value: FEE}(bad[i], KYBER_ID, 10e6 - bad[i].keeperFee, r);
        }
    }

    function test_buy_needs_keeper_enabled_venue_route_and_time() public {
        BuyOrder memory o = _buyOrder(1e6);
        address box = route.buyBoxOf(o);
        _fund(box, 10e6);
        bytes memory r = _kyberRoute(address(usdg), address(nvda), 10e6 - o.keeperFee, box);
        vm.prank(stranger);
        vm.expectRevert(RhStockRoute.NotKeeper.selector);
        route.openAndBuy{value: FEE}(o, KYBER_ID, 10e6 - o.keeperFee, r);
        vm.prank(keeperA);
        vm.expectRevert(RhStockRoute.VenueOff.selector);
        route.openAndBuy{value: FEE}(o, 9, 10e6 - o.keeperFee, r);
        BuyOrder memory t = _buyOrder(1e6);
        t.stock = address(tsla);
        vm.prank(keeperA);
        vm.expectRevert(RhStockRoute.NoRoute.selector);
        route.openAndBuy{value: FEE}(t, KYBER_ID, 10e6 - o.keeperFee, r);
        vm.warp(o.deadline + 1);
        vm.prank(keeperA);
        vm.expectRevert(RhBoxBase.TooLate.selector);
        route.openAndBuy{value: FEE}(o, KYBER_ID, 10e6 - o.keeperFee, r);
    }

    /// T-F3: every field of the Kyber calldata the box checks.
    function test_kyber_calldata_checks() public {
        BuyOrder memory o = _buyOrder(1e6);
        address box = route.buyBoxOf(o);
        _fund(box, 10e6);
        uint256 a = 10e6 - o.keeperFee;
        KyberCheck.SwapExecutionParams memory p;
        bytes[] memory routes = new bytes[](8);
        uint8[] memory codes = new uint8[](8);
        p = _kyberParams(address(usdg), address(nvda), a, box);
        routes[0] = abi.encodeWithSelector(bytes4(0xdeadbeef), p);
        codes[0] = 1;
        p = _kyberParams(address(tsla), address(nvda), a, box);
        routes[1] = abi.encodeWithSelector(KyberCheck.SWAP, p);
        codes[1] = 2;
        p = _kyberParams(address(usdg), address(tsla), a, box);
        routes[2] = abi.encodeWithSelector(KyberCheck.SWAP, p);
        codes[2] = 3;
        p = _kyberParams(address(usdg), address(nvda), a, stranger);
        routes[3] = abi.encodeWithSelector(KyberCheck.SWAP, p);
        codes[3] = 4;
        p = _kyberParams(address(usdg), address(nvda), a - 1, box);
        routes[4] = abi.encodeWithSelector(KyberCheck.SWAP, p);
        codes[4] = 5;
        p = _kyberParams(address(usdg), address(nvda), a, box);
        p.desc.feeReceivers = new address[](1);
        p.desc.feeReceivers[0] = stranger;
        routes[5] = abi.encodeWithSelector(KyberCheck.SWAP, p);
        codes[5] = 6;
        p = _kyberParams(address(usdg), address(nvda), a, box);
        p.desc.permit = hex"01";
        routes[6] = abi.encodeWithSelector(KyberCheck.SWAP, p);
        codes[6] = 7;
        routes[7] = hex"e21f";
        codes[7] = 1;
        for (uint256 i; i < routes.length; ++i) {
            vm.prank(keeperA);
            vm.expectRevert(abi.encodeWithSelector(KyberCheck.KyberRoute.selector, codes[i]));
            route.openAndBuy{value: FEE}(o, KYBER_ID, a, routes[i]);
        }
        // a Kyber router that pays someone else is caught by the balance delta even when the calldata is right
        kyber.setPayTo(stranger);
        vm.prank(keeperA);
        vm.expectRevert(abi.encodeWithSelector(RhBoxBase.Slippage.selector, 0, a * o.minRate / 1e18));
        route.openAndBuy{value: FEE}(o, KYBER_ID, a, _kyberRoute(address(usdg), address(nvda), a, box));
        // ...and one that pulls more than the exact approval fails
        kyber.setPayTo(address(0));
        kyber.setExtraPull(1);
        vm.prank(keeperA);
        vm.expectRevert(RhBoxBase.SwapFailed.selector);
        route.openAndBuy{value: FEE}(o, KYBER_ID, a, _kyberRoute(address(usdg), address(nvda), a, box));
    }

    /// Round 2 L-3: every venue is Kyber, so the calldata check runs first; a venue that misbehaves AFTER passing it
    /// (what a hostile Kyber executor could do) is still bounded by the balance deltas.
    function test_generic_venue_bounded_by_balance_deltas() public {
        BuyOrder memory o = _buyOrder(1e6);
        address box = route.buyBoxOf(o);
        _fund(box, 10e6);
        uint256 a = 10e6 - o.keeperFee;
        address u = address(usdg);
        address n = address(nvda);
        // calldata that names another receiver or amount never reaches the venue
        vm.prank(keeperA);
        vm.expectRevert(abi.encodeWithSelector(KyberCheck.KyberRoute.selector, uint8(4)));
        route.openAndBuy{value: FEE}(o, DELTA_ID, a, _genericRoute(u, n, a, a * PAR / 1e18, stranger));
        // checked calldata, then the venue pays the stranger: no stock arrives
        vm.prank(keeperA);
        vm.expectRevert();
        route.openAndBuy{value: FEE}(o, DELTA_ID, a, _hostile(u, n, a, box, abi.encodeCall(generic.swap, (u, n, a, a * PAR / 1e18, stranger))));
        // pulls more than amountIn: exact approval refuses
        vm.prank(keeperA);
        vm.expectRevert(RhBoxBase.SwapFailed.selector);
        route.openAndBuy{value: FEE}(o, DELTA_ID, a, _hostile(u, n, a, box, abi.encodeCall(generic.swap, (u, n, a + 1, a * PAR / 1e18, box))));
        // tries to take the box's USDG directly
        vm.prank(keeperA);
        vm.expectRevert(RhBoxBase.SwapFailed.selector);
        route.openAndBuy{value: FEE}(o, DELTA_ID, a, _hostile(u, n, a, box, abi.encodeCall(generic.steal, (u, box, 10e6))));
        // re-enters the route during the swap
        bytes memory reenter = abi.encodeCall(
            generic.callAny, (address(route), abi.encodeCall(RhStockRoute.refundBuy, (o)))
        );
        vm.prank(keeperA);
        vm.expectRevert(RhBoxBase.SwapFailed.selector);
        route.openAndBuy{value: FEE}(o, DELTA_ID, a, _hostile(u, n, a, box, reenter));
        assertEq(usdg.balanceOf(box), 10e6);
    }

    /// Round 2 L-3: `addVenue` accepts the Kyber kind only; the generic (balance-delta-only) kind is refused for ever.
    function test_R2_L3_addVenue_refuses_the_generic_kind() public {
        vm.prank(owner);
        vm.expectRevert(RhStockRoute.BadVenue.selector);
        route.addVenue(GENERIC_ID, Venue(address(generic), address(generic), VENUE_GENERIC, true));
        assertEq(route.venue(GENERIC_ID).router, address(0), "nothing enrolled");
        Venue memory v = route.venue(DELTA_ID);
        assertEq(v.kind, VENUE_KYBER, "venue ids stay readable");
        assertTrue(v.enabled);
    }

    // ───────────────────────────── refund / sweep (T-F4) ─────────────────────────────

    function test_refund_after_deadline_by_anyone() public {
        BuyOrder memory o = _buyOrder(10e6);
        address box = route.buyBoxOf(o);
        _fund(box, 30e6);
        vm.prank(keeperA); // before the deadline nobody refunds, the keeper included
        vm.expectRevert(RhBoxBase.TooEarly.selector);
        route.refundBuy{value: FEE}(o);
        vm.warp(o.deadline + GRACE + 1);
        uint256 eth0 = stranger.balance;
        vm.prank(stranger);
        bytes32 id = route.refundBuy{value: 1 ether}(o);
        assertTrue(id != bytes32(0));
        (address from, bytes32 to, uint256 amount) = _lastWarp();
        assertEq(from, usdgRouter);
        assertEq(to, USER);
        assertEq(amount, 30e6 - o.keeperFee);
        assertEq(mailbox.lastSent().recipient, SN_USDG);
        assertEq(usdg.balanceOf(stranger), o.keeperFee);
        assertEq(stranger.balance, eth0 - FEE);
        assertEq(RhBuyBox(payable(box)).state(), 2);
        vm.prank(stranger);
        vm.expectRevert(RhBoxBase.Done.selector);
        route.refundBuy{value: FEE}(o);
        // a late Layerswap delivery: swept home, minus the keeper fee for whoever fronts the bridge fee (audit M-2)
        _fund(box, 5e6);
        vm.prank(stranger);
        route.sweepBuy{value: FEE}(o, address(usdg));
        (,, amount) = _lastWarp();
        assertEq(amount, 5e6 - o.keeperFee);
        assertEq(usdg.balanceOf(stranger), 2 * o.keeperFee);
        _assertNoAllowances(box);
    }

    function test_refund_edge_cases() public {
        BuyOrder memory o = _buyOrder(10e6);
        vm.warp(o.deadline + GRACE + 1);
        vm.prank(stranger);
        vm.expectRevert(RhBoxBase.Nothing.selector);
        route.refundBuy{value: FEE}(o);
        // less than the keeper fee arrived: nothing to bridge, so no refund and the box is NOT made final (audit M-2)
        _fund(route.buyBoxOf(o), 100_000);
        uint256 n0 = mailbox.sentCount();
        vm.prank(stranger);
        vm.expectRevert(RhBoxBase.Nothing.selector);
        route.refundBuy(o);
        assertEq(mailbox.sentCount(), n0);
        assertEq(usdg.balanceOf(stranger), 0);
        // sweep only after final
        BuyOrder memory p = _buyOrder(11e6);
        _fund(route.buyBoxOf(p), 11e6);
        vm.warp(p.deadline + GRACE + 1);
        vm.prank(stranger);
        vm.expectRevert(RhBoxBase.NotDone.selector);
        route.sweepBuy{value: FEE}(p, address(usdg));
        // sweep refuses other tokens
        vm.warp(p.deadline + GRACE + 1);
        vm.prank(stranger);
        route.refundBuy{value: FEE}(p);
        vm.prank(stranger);
        vm.expectRevert(RhStockRoute.NoRoute.selector);
        route.sweepBuy{value: FEE}(p, address(tsla));
    }

    function test_eth_rejecting_caller_only_hurts_itself() public {
        BuyOrder memory o = _buyOrder(10e6);
        _fund(route.buyBoxOf(o), 10e6);
        vm.warp(o.deadline + GRACE + 1);
        EthRejecter r = new EthRejecter();
        vm.deal(address(r), 1 ether);
        vm.expectRevert(RhBoxBase.EthRefundFailed.selector);
        r.forward{value: 1 ether}(address(route), abi.encodeCall(RhStockRoute.refundBuy, (o)));
        // exact fee: nothing to refund, so it works
        r.forward{value: FEE}(address(route), abi.encodeCall(RhStockRoute.refundBuy, (o)));
    }

    // ───────────────────────────── sell (T-F5) ─────────────────────────────

    function _seedCollateral(uint256 amount) internal {
        nvda.mint(nvdaRouter, amount); // stands for earlier buys locked in the router
    }

    function test_sell_happy_path() public {
        _seedCollateral(10e18);
        SellOrder memory o = _sellOrder(1e18, 99e6, 98e6);
        address box = route.sellBoxOf(o);
        _release(SN_NVDA, nvdaRouter, box, 1e18);
        assertEq(nvda.balanceOf(box), 1e18);
        assertEq(guard.available(nvdaRouter), 99e18);
        uint256 out = 100e6;
        uint256 eth0 = keeperA.balance;
        vm.prank(keeperA);
        route.openAndSell{value: FEE}(o, DELTA_ID, _genericRoute(address(nvda), address(usdg), 1e18, out, box));
        assertEq(depository.count(), 1);
        MockDepository.Dep memory d = depository.depAt(0);
        assertEq(d.id, o.lsId);
        assertEq(d.token, address(usdg));
        assertEq(d.receiver, lsReceiver);
        assertEq(d.amount, 98e6);
        assertEq(d.from, box);
        assertEq(usdg.balanceOf(lsReceiver), 98e6);
        assertEq(usdg.balanceOf(keeperA), o.keeperFee);
        // surplus 100 - 0.1 - 98 = 1.9 USDG >= 0.5: back to the user as S-USDG
        (address from, bytes32 to, uint256 amount) = _lastWarp();
        assertEq(from, usdgRouter);
        assertEq(to, USER);
        assertEq(amount, out - o.keeperFee - 98e6);
        assertEq(usdg.balanceOf(box), 0);
        assertEq(RhSellBox(payable(box)).state(), 1);
        assertEq(keeperA.balance, eth0 - FEE);
        _assertNoAllowances(box);
    }

    function test_sell_surplus_without_fee_waits_for_sweep_and_lsAll() public {
        _seedCollateral(10e18);
        SellOrder memory o = _sellOrder(1e18, 99e6, 98e6);
        address box = route.sellBoxOf(o);
        _release(SN_NVDA, nvdaRouter, box, 1e18);
        uint256 n0 = mailbox.sentCount();
        vm.prank(keeperA);
        route.openAndSell(o, DELTA_ID, _genericRoute(address(nvda), address(usdg), 1e18, 100e6, box));
        assertEq(mailbox.sentCount(), n0, "no fee sent: the surplus waits");
        assertEq(usdg.balanceOf(box), 100e6 - o.keeperFee - 98e6);
        vm.prank(keeperA); // inside the grace a sweep is the keeper's; a USDG sweep pays it the keeper fee
        route.sweepSell{value: FEE}(o, address(usdg));
        assertEq(usdg.balanceOf(box), 0);
        (,, uint256 swept) = _lastWarp();
        assertEq(swept, 100e6 - 98e6 - 2 * o.keeperFee);

        SellOrder memory a = _sellOrder(1e18, 99e6, 98e6);
        a.lsAll = true;
        a.salt = bytes32(uint256(77));
        address boxA = route.sellBoxOf(a);
        _release(SN_NVDA, nvdaRouter, boxA, 1e18);
        vm.prank(keeperA);
        route.openAndSell(a, DELTA_ID, _genericRoute(address(nvda), address(usdg), 1e18, 100e6, boxA));
        assertEq(depository.depAt(depository.count() - 1).amount, 100e6 - a.keeperFee, "lsAll deposits all net proceeds");
    }

    function test_sell_guards() public {
        _seedCollateral(10e18);
        SellOrder memory o = _sellOrder(1e18, 99e6, 98e6);
        address box = route.sellBoxOf(o);
        bytes memory r = _genericRoute(address(nvda), address(usdg), 1e18, 100e6, box);
        vm.prank(keeperA);
        vm.expectRevert(abi.encodeWithSelector(RhBoxBase.Short.selector, 0, 1e18));
        route.openAndSell(o, DELTA_ID, r); // the release has not landed
        _release(SN_NVDA, nvdaRouter, box, 1e18);
        vm.prank(keeperA);
        vm.expectRevert(abi.encodeWithSelector(RhBoxBase.Slippage.selector, 98e6, 99e6));
        route.openAndSell(o, DELTA_ID, _genericRoute(address(nvda), address(usdg), 1e18, 98e6, box));
        depository.setPullBps(9_000); // a Depository that pulls less than asked
        vm.prank(keeperA);
        vm.expectRevert(abi.encodeWithSelector(RhBoxBase.DepositMismatch.selector, 98e6 * 9 / 10, 98e6));
        route.openAndSell(o, DELTA_ID, r);
        depository.setPullBps(10_000);
        vm.prank(stranger);
        vm.expectRevert(RhStockRoute.NotKeeper.selector);
        route.openAndSell(o, DELTA_ID, r);

        // net proceeds must cover lsAmount
        SellOrder memory t = _sellOrder(1e18, 99e6, 99e6);
        t.salt = bytes32(uint256(9));
        address tb = route.sellBoxOf(t);
        _release(SN_NVDA, nvdaRouter, tb, 1e18);
        vm.prank(keeperA);
        vm.expectRevert(abi.encodeWithSelector(RhBoxBase.Short.selector, 99e6, 99e6 + t.keeperFee));
        route.openAndSell(t, DELTA_ID, _genericRoute(address(nvda), address(usdg), 1e18, 99e6, tb));

        vm.warp(o.deadline + 1);
        vm.prank(keeperA);
        vm.expectRevert(RhBoxBase.TooLate.selector);
        route.openAndSell(o, DELTA_ID, r);
    }

    function test_sell_closes_at_layerswap_expiry() public {
        _seedCollateral(10e18);
        SellOrder memory o = _sellOrder(1e18, 99e6, 98e6);
        o.lsExpiry = uint64(vm.getBlockTimestamp() + 10 minutes);
        address box = route.sellBoxOf(o);
        _release(SN_NVDA, nvdaRouter, box, 1e18);
        vm.warp(o.lsExpiry + GRACE + 1);
        vm.prank(keeperA);
        vm.expectRevert(RhBoxBase.TooLate.selector);
        route.openAndSell(o, DELTA_ID, _genericRoute(address(nvda), address(usdg), 1e18, 100e6, box));
        vm.prank(stranger);
        route.returnSell{value: FEE}(o); // before the order deadline, but the swap expired: back to S-
        (address from, bytes32 to, uint256 amount) = _lastWarp();
        assertEq(from, nvdaRouter);
        assertEq(to, USER);
        assertEq(amount, 1e18);
    }

    function test_returnSell_after_deadline() public {
        _seedCollateral(10e18);
        SellOrder memory o = _sellOrder(2e18, 99e6, 98e6);
        address box = route.sellBoxOf(o);
        _release(SN_NVDA, nvdaRouter, box, 2e18);
        vm.prank(keeperA); // before the deadline nobody returns, the keeper included
        vm.expectRevert(RhBoxBase.TooEarly.selector);
        route.returnSell{value: FEE}(o);
        vm.warp(o.deadline + GRACE + 1);
        vm.prank(stranger);
        route.returnSell{value: FEE}(o);
        (address from, bytes32 to, uint256 amount) = _lastWarp();
        assertEq(from, nvdaRouter);
        assertEq(to, USER);
        assertEq(amount, 2e18);
        assertEq(nvda.balanceOf(nvdaRouter), 10e18, "the stock is collateral again");
        assertEq(RhSellBox(payable(box)).state(), 2);
        vm.prank(stranger);
        vm.expectRevert(RhBoxBase.Done.selector);
        route.returnSell{value: FEE}(o);
    }

    function test_usdg_cash_out_sell_needs_no_venue() public {
        usdg.mint(usdgRouter, 1_000e6);
        SellOrder memory o = _sellOrder(50e6, 50e6, 49e6);
        o.token = address(usdg);
        address box = route.sellBoxOf(o);
        _release(SN_USDG, usdgRouter, box, 50e6);
        vm.prank(keeperA);
        route.openAndSell{value: FEE}(o, 0, "");
        assertEq(usdg.balanceOf(lsReceiver), 49e6);
        assertEq(usdg.balanceOf(keeperA), o.keeperFee);
    }

    // ───────────────────────────── guard on the real release path (T-F8) ─────────────────────────────

    function test_release_over_the_limit_waits_then_lands() public {
        _seedCollateral(500e18);
        address box = makeAddr("sellBox");
        bytes memory m = mailbox.messageFrom(SN, SN_NVDA, nvdaRouter, abi.encodePacked(bytes32(uint256(uint160(box))), uint256(80e18)));
        mailbox.process("", m);
        bytes memory m2 = mailbox.messageFrom(SN, SN_NVDA, nvdaRouter, abi.encodePacked(bytes32(uint256(uint160(box))), uint256(80e18)));
        vm.expectRevert("Mailbox: ISM verification failed");
        mailbox.process("", m2);
        vm.warp(vm.getBlockTimestamp() + 36 minutes); // 20 + 60 refilled
        mailbox.process("", m2); // the same message, relayed again
        assertEq(nvda.balanceOf(box), 160e18);
    }

    function test_release_paused_and_forged_sender() public {
        _seedCollateral(50e18);
        address box = makeAddr("sellBox");
        vm.prank(pauser);
        guard.pause(uint64(vm.getBlockTimestamp() + 1 hours));
        bytes memory m = mailbox.messageFrom(SN, SN_NVDA, nvdaRouter, abi.encodePacked(bytes32(uint256(uint160(box))), uint256(1e18)));
        vm.expectRevert("Mailbox: ISM verification failed");
        mailbox.process("", m);
        vm.warp(vm.getBlockTimestamp() + 1 hours);
        mailbox.process("", m);
        assertEq(nvda.balanceOf(box), 1e18);
        // a Starknet contract that is not the enrolled S- token: the router refuses and the bucket is untouched
        uint256 avail = guard.available(nvdaRouter);
        bytes memory f = mailbox.messageFrom(SN, SN_TSLA, nvdaRouter, abi.encodePacked(bytes32(uint256(uint160(box))), uint256(1e18)));
        vm.expectRevert();
        mailbox.process("", f);
        assertEq(guard.available(nvdaRouter), avail);
        // the default ISM says no: nothing moves
        defaultIsm.set(false);
        bytes memory g = mailbox.messageFrom(SN, SN_NVDA, nvdaRouter, abi.encodePacked(bytes32(uint256(uint160(box))), uint256(1e18)));
        vm.expectRevert("Mailbox: ISM verification failed");
        mailbox.process("", g);
    }

    // ───────────────────────────── home box (T-F6) ─────────────────────────────

    function test_home_box_flush() public {
        address home = route.homeBoxOf(USER);
        usdg.mint(home, 12e6); // a Layerswap refund
        vm.prank(keeperA); // a stranger needs noteHome + the grace (audit H1: StockRouteAuditFix.t.sol)
        route.flushHome{value: FEE}(USER, address(usdg));
        (address from, bytes32 to, uint256 amount) = _lastWarp();
        assertEq(from, usdgRouter);
        assertEq(to, USER);
        assertEq(amount, 12e6);
        assertEq(RhHomeBox(payable(home)).snUser(), USER);
        vm.startPrank(keeperA);
        vm.expectRevert(RhStockRoute.BadRescue.selector);
        route.flushHome{value: FEE}(bytes32(0), address(usdg));
        vm.expectRevert(RhBoxBase.Nothing.selector);
        route.flushHome{value: FEE}(USER, address(usdg));
        vm.stopPrank();
    }

    // ───────────────────────────── rescue (T-F7) ─────────────────────────────

    uint64 internal rescueSeqCtr;

    /// The browser's rescue body: lsExpiry = its Layerswap swap's expiry (here now + 5 h), seq strictly increasing.
    function _rescueBody(uint8 kind, bytes memory order, uint8 action, address payTo, bytes32 lsId, address lsRecv, uint256 lsAmt)
        internal
        returns (bytes memory)
    {
        return abi.encode(kind, order, action, payTo, lsId, lsRecv, lsAmt, uint64(vm.getBlockTimestamp() + 5 hours), ++rescueSeqCtr);
    }

    function test_rescue_buy_box_to_evm() public {
        BuyOrder memory o = _buyOrder(10e6);
        address box = route.buyBoxOf(o);
        _fund(box, 40e6);
        address payTo = makeAddr("usersEvmWallet");
        bytes memory body = _rescueBody(KIND_BUY, abi.encode(o), ACTION_PAY_TO_EVM, payTo, 0, address(0), 0);
        // accepted at once, even before the deadline (review B-F1); it executes only after the deadline AND the delay
        bytes memory m = mailbox.messageFrom(SN, USER, address(route), body);
        mailbox.process("", m);
        (uint8 kind,, address p,,,,, uint64 nb, bool vetoed) = route.rescueOf(box);
        assertEq(kind, KIND_BUY);
        assertEq(p, payTo);
        assertEq(nb, vm.getBlockTimestamp() + 2 hours);
        assertFalse(vetoed);
        assertTrue(route.rescuePending(box));
        vm.expectRevert(RhStockRoute.NotExpired.selector);
        route.executeRescue(KIND_BUY, abi.encode(o), new address[](0));
        vm.warp(o.deadline + 1);
        vm.expectRevert(RhStockRoute.TooEarly.selector);
        route.executeRescue(KIND_BUY, abi.encode(o), new address[](0));
        vm.warp(nb);
        vm.prank(stranger);
        route.executeRescue(KIND_BUY, abi.encode(o), new address[](0));
        assertEq(usdg.balanceOf(payTo), 40e6);
        _fund(box, 1e6); // a late delivery: the same request catches it, to the same payTo, inside the window
        route.executeRescue(KIND_BUY, abi.encode(o), new address[](0));
        assertEq(usdg.balanceOf(payTo), 41e6);
        vm.warp(uint256(nb) + 1 days + 1);
        vm.expectRevert(RhStockRoute.TooLate.selector);
        route.executeRescue(KIND_BUY, abi.encode(o), new address[](0));
    }

    function test_rescue_only_from_the_orders_own_starknet_account() public {
        BuyOrder memory o = _buyOrder(10e6);
        vm.warp(o.deadline + 1);
        bytes memory body = _rescueBody(KIND_BUY, abi.encode(o), ACTION_PAY_TO_EVM, stranger, 0, address(0), 0);
        vm.expectRevert(RhStockRoute.NotYourOrder.selector);
        mailbox.inbound(SN, bytes32(uint256(0xbad)), address(route), body);
        vm.expectRevert("Mailbox: ISM verification failed"); // the guard refuses any other origin
        mailbox.inbound(1, USER, address(route), body);
        vm.prank(stranger);
        vm.expectRevert(RhStockRoute.OnlyMailbox.selector);
        route.handle(SN, USER, body);
        bytes memory badAction = _rescueBody(KIND_BUY, abi.encode(o), 3, stranger, 0, address(0), 0);
        vm.expectRevert(RhStockRoute.BadRescue.selector);
        mailbox.inbound(SN, USER, address(route), badAction);
        bytes memory noPayTo = _rescueBody(KIND_BUY, abi.encode(o), ACTION_PAY_TO_EVM, address(0), 0, address(0), 0);
        vm.expectRevert(RhStockRoute.BadRescue.selector);
        mailbox.inbound(SN, USER, address(route), noPayTo);
    }

    function test_rescue_veto_delays_and_a_new_request_works() public {
        SellOrder memory o = _sellOrder(1e18, 1, 1);
        address box = route.sellBoxOf(o);
        _seedCollateral(5e18);
        _release(SN_NVDA, nvdaRouter, box, 1e18);
        vm.warp(o.deadline + 1);
        address payTo = makeAddr("evm");
        bytes memory body = _rescueBody(KIND_SELL, abi.encode(o), ACTION_PAY_TO_EVM, payTo, 0, address(0), 0);
        mailbox.inbound(SN, USER, address(route), body);
        vm.prank(stranger);
        vm.expectRevert(RhStockRoute.Unauthorized.selector);
        route.vetoRescue(box);
        vm.prank(guardian);
        route.vetoRescue(box);
        vm.warp(vm.getBlockTimestamp() + 2 hours);
        vm.expectRevert(RhStockRoute.Vetoed.selector);
        route.executeRescue(KIND_SELL, abi.encode(o), new address[](0));
        vm.prank(guardian);
        vm.expectRevert(RhStockRoute.TooLate.selector);
        route.vetoRescue(box);
        mailbox.inbound(SN, USER, address(route), _rescueBody(KIND_SELL, abi.encode(o), ACTION_PAY_TO_EVM, payTo, 0, address(0), 0)); // the user asks again
        vm.warp(vm.getBlockTimestamp() + 2 hours);
        route.executeRescue(KIND_SELL, abi.encode(o), new address[](0));
        assertEq(nvda.balanceOf(payTo), 1e18, "the real stock, to the user's EVM address");
    }

    function test_rescue_into_the_users_own_layerswap_swap() public {
        BuyOrder memory o = _buyOrder(10e6);
        address box = route.buyBoxOf(o);
        _fund(box, 25e6);
        vm.warp(o.deadline + 1);
        bytes32 lsId = keccak256("users-own-swap");
        address recv = makeAddr("lsHot");
        mailbox.inbound(SN, USER, address(route), _rescueBody(KIND_BUY, abi.encode(o), ACTION_LAYERSWAP, address(0), lsId, recv, 24e6));
        vm.warp(vm.getBlockTimestamp() + 2 hours);
        route.executeRescue(KIND_BUY, abi.encode(o), new address[](0));
        MockDepository.Dep memory d = depository.depAt(depository.count() - 1);
        assertEq(d.id, lsId);
        assertEq(d.receiver, recv);
        assertEq(d.amount, 24e6);
        assertEq(usdg.balanceOf(box), 1e6, "the rest stays for refund/sweep");
        _assertNoAllowances(box);
    }

    function test_rescue_home_box_with_extra_tokens() public {
        address home = route.homeBoxOf(USER);
        usdg.mint(home, 3e6);
        tsla.mint(home, 2e18); // an unrouted token
        mailbox.inbound(SN, USER, address(route), _rescueBody(KIND_HOME, abi.encode(USER), ACTION_PAY_TO_EVM, stranger, 0, address(0), 0));
        vm.warp(vm.getBlockTimestamp() + 2 hours);
        address[] memory extra = new address[](1);
        extra[0] = address(tsla);
        route.executeRescue(KIND_HOME, abi.encode(USER), extra);
        assertEq(usdg.balanceOf(stranger), 3e6);
        assertEq(tsla.balanceOf(stranger), 2e18);
    }

    // ───────────────────────────── helpers ─────────────────────────────

    function _assertNoAllowances(address box) internal view {
        address[6] memory spenders = [address(kyber), address(generic), usdgRouter, nvdaRouter, address(depository), keeperA];
        address[3] memory tokens = [address(usdg), address(nvda), address(tsla)];
        for (uint256 i; i < tokens.length; ++i) {
            for (uint256 j; j < spenders.length; ++j) {
                assertEq(IERC20(tokens[i]).allowance(box, spenders[j]), 0, "I2: allowance left");
            }
        }
    }
}
