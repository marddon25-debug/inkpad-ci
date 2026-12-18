// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MirrorVaultEvm} from "../src/mirror/MirrorVaultEvm.sol";
import {MirrorRelay} from "../src/mirror/MirrorRelay.sol";
import {MirrorHubEvm} from "../src/mirror/MirrorHubEvm.sol";
import {MirrorToken} from "../src/mirror/MirrorToken.sol";
import {MirrorQuorum} from "../src/mirror/MirrorQuorum.sol";
import {MirrorQueueRouter} from "../src/mirror/MirrorQueueRouter.sol";
import {MirrorBatchCourier} from "../src/mirror/MirrorBatchCourier.sol";
import {ChainRouter, StockToken} from "./MirrorEvm.t.sol";
import {Usdc6} from "./MirrorExpress.t.sol";

/// Stands in for KyberSwap: pulls USDG from the caller and pays a stock. `spend` may differ from what was approved
/// (adversarial routes); `hook` is called mid-swap (re-entrancy attempts).
contract QAgg {
    IERC20 public immutable usdg;
    address public hook;
    bytes public hookData;
    constructor(address u) { usdg = IERC20(u); }
    function setHook(address h, bytes calldata d) external { hook = h; hookData = d; }
    function swap(uint256 spend, address token, uint256 out, address to) external {
        usdg.transferFrom(msg.sender, address(this), spend);
        if (hook != address(0)) {
            (bool ok, bytes memory r) = hook.call(hookData);
            if (!ok) assembly { revert(add(r, 32), mload(r)) }
        }
        IERC20(token).transfer(to, out);
    }
}

/// v6: Relay's destination call only enqueues; the executor swaps and locks every buy of a transaction as ONE vault
/// deposit per stock; the batch courier on Arc splits it back per buyer on a 2-of-2 voucher.
contract MirrorQueueRouteTest is Test {
    uint64 constant RH = 6180753054346818345;
    uint64 constant BASE = 15971525489660198786;
    uint64 constant ARC = 6370580034781731079;

    ChainRouter rhRouter;
    ChainRouter baseRouter;
    ChainRouter arcRouter;
    MirrorVaultEvm vault;
    MirrorRelay relay;
    MirrorHubEvm hub;
    StockToken tsla;
    StockToken nvda;
    MirrorToken uTsla;
    MirrorToken uNvda;
    Usdc6 usdg;
    QAgg agg;
    MirrorQuorum quorum;
    MirrorQueueRouter router;
    MirrorBatchCourier courier;
    address owner = makeAddr("owner");
    address guardian = makeAddr("guardian");
    address fees = makeAddr("fees");
    address executor = makeAddr("executor");
    address solver = makeAddr("relayRouter"); // Relay's router on Robinhood: the destination call's msg.sender
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address carol = makeAddr("carol");
    address ref = makeAddr("ref");
    uint256 k1 = 0xA11;
    uint256 k2 = 0xB22;

    function setUp() public {
        rhRouter = new ChainRouter();
        baseRouter = new ChainRouter();
        arcRouter = new ChainRouter();
        vault = new MirrorVaultEvm(address(rhRouter), BASE, owner);
        relay = new MirrorRelay(address(baseRouter), RH, ARC, owner);
        hub = new MirrorHubEvm(address(arcRouter), BASE, owner, guardian);
        tsla = new StockToken();
        nvda = new StockToken();
        usdg = new Usdc6();
        address[] memory ss = new address[](2);
        ss[0] = vm.addr(k1);
        ss[1] = vm.addr(k2);
        quorum = new MirrorQuorum(owner, guardian, ss, 2);
        vm.startPrank(owner);
        vault.wireRelay(address(relay));
        relay.wire(address(vault), address(hub));
        hub.wireRelay(address(relay));
        vault.listToken(address(tsla), 0.001e18);
        vault.listToken(address(nvda), 0.001e18);
        uTsla = MirrorToken(hub.listStock("Uni Tesla", "UniTSLA", 18, address(tsla)));
        uNvda = MirrorToken(hub.listStock("Uni Nvidia", "UniNVDA", 18, address(nvda)));
        hub.setMintLimit(address(uTsla), 1_000e18, 1e18);
        hub.setMintLimit(address(uNvda), 1_000e18, 1e18);
        hub.setFastSigner(address(quorum));
        hub.setFastCap(address(uTsla), 50e18);
        hub.setFastCap(address(uNvda), 50e18);
        vm.stopPrank();
        vm.deal(address(relay), 1 ether);
        agg = new QAgg(address(usdg));
        tsla.mint(address(agg), 1_000e18);
        nvda.mint(address(agg), 1_000e18);
        courier = new MirrorBatchCourier(address(hub), address(quorum), owner);
        router = new MirrorQueueRouter(address(usdg), address(agg), address(vault), address(courier), executor);
        vm.deal(executor, 1 ether);
    }

    // ------------------------------------------------------------------ helpers

    /// What Relay's solver does: USDG arrives at its router, which approves and calls enqueue (one destination call).
    function _enqueue(address to, address stock, uint256 delivered, uint96 minStock, uint96 maxCost) internal returns (MirrorQueueRouter.Buy memory b) {
        usdg.mint(solver, delivered);
        vm.startPrank(solver);
        usdg.approve(address(router), type(uint256).max);
        uint64 id = router.enqueue(stock, type(uint256).max, minStock, maxCost, to, to, ref, 600, keccak256(abi.encode(to, delivered)));
        vm.stopPrank();
        b = MirrorQueueRouter.Buy(id, uint64(block.timestamp + 600), stock, to, to, ref, uint96(delivered), minStock, maxCost, keccak256(abi.encode(to, delivered)));
        assertEq(router.pending(id), router.hashOf(b));
    }

    function _leg(MirrorQueueRouter.Buy memory b, uint96 cost, uint256 out) internal view returns (MirrorQueueRouter.Leg memory) {
        return MirrorQueueRouter.Leg(b, cost, abi.encodeCall(QAgg.swap, (b.usdgIn - cost, b.stock, out, address(router))));
    }

    function _exec(MirrorQueueRouter.Leg[] memory legs) internal {
        vm.prank(executor);
        router.execute{value: 0.01 ether}(legs);
    }

    function _sig2(bytes32 d) internal view returns (bytes memory) {
        (uint8 v1, bytes32 r1, bytes32 s1) = vm.sign(k1, d);
        (uint8 v2, bytes32 r2, bytes32 s2) = vm.sign(k2, d);
        return vm.addr(k1) < vm.addr(k2) ? abi.encodePacked(r1, s1, v1, r2, s2, v2) : abi.encodePacked(r2, s2, v2, r1, s1, v1);
    }

    struct Args { uint256 total; bytes sig; uint64 dl; bytes hs; }

    function _args(MirrorToken uni, uint64 depositId, MirrorBatchCourier.Leg[] memory legs, bool fast) internal view returns (Args memory a) {
        for (uint256 i; i < legs.length; i++) a.total += legs[i].amount;
        a.sig = _sig2(this.courierDigest(address(uni), depositId, a.total, legs));
        a.dl = uint64(block.timestamp + 10 minutes);
        a.hs = fast ? _sig2(hub.fastDigest(address(uni), address(courier), a.total, depositId, a.dl)) : bytes("");
    }

    function _deliver(MirrorToken uni, uint64 depositId, MirrorBatchCourier.Leg[] memory legs, bool fast) internal {
        Args memory a = _args(uni, depositId, legs, fast);
        courier.deliver(address(uni), depositId, a.total, legs, a.sig, a.dl, a.hs);
    }

    function courierDigest(address t, uint64 id, uint256 total, MirrorBatchCourier.Leg[] calldata legs) external view returns (bytes32) {
        return courier.digest(t, id, total, legs);
    }

    function _carry(uint256 i) internal {
        (, , , bytes memory data) = rhRouter.sent(i);
        baseRouter.deliver(address(relay), RH, address(vault), data);
        arcRouter.deliver(address(hub), BASE, address(relay), baseRouter.last().data);
    }

    function _legs3() internal returns (MirrorQueueRouter.Leg[] memory legs) {
        MirrorQueueRouter.Buy memory a = _enqueue(alice, address(tsla), 100e6, 0.24e18, 0.2e6);
        MirrorQueueRouter.Buy memory b = _enqueue(bob, address(tsla), 10e6, 0.024e18, 0.2e6);
        MirrorQueueRouter.Buy memory c = _enqueue(carol, address(nvda), 1_000e6, 5e18, 0.2e6);
        legs = new MirrorQueueRouter.Leg[](3);
        legs[0] = _leg(a, 0.05e6, 0.25e18);
        legs[1] = _leg(b, 0.05e6, 0.025e18);
        legs[2] = _leg(c, 0.12e6, 5.2e18);
    }

    // ------------------------------------------------------------------ the route

    function test_enqueue_takes_all_delivered_usdg_and_commits_one_hash() public {
        uint256 g = gasleft();
        usdg.mint(solver, 10.0123e6);
        vm.startPrank(solver);
        usdg.approve(address(router), type(uint256).max);
        g = gasleft();
        uint64 id = router.enqueue(address(tsla), type(uint256).max, 1, 0.2e6, alice, alice, alice, 600, bytes32(uint256(7)));
        emit log_named_uint("enqueue gas (warm router balance aside)", g - gasleft());
        vm.stopPrank();
        assertEq(usdg.balanceOf(solver), 0); // EXACT_INPUT's extra included: nothing left behind, no sweep call
        assertEq(usdg.balanceOf(address(router)), 10.0123e6);
        // ref == arcTo is dropped
        assertEq(router.pending(id), router.hashOf(MirrorQueueRouter.Buy(id, uint64(block.timestamp + 600), address(tsla), alice, alice, address(0), 10.0123e6, 1, 0.2e6, bytes32(uint256(7)))));
    }

    function test_three_buys_two_stocks_one_tx_two_deposits_delivered_per_buyer_2of2() public {
        MirrorQueueRouter.Leg[] memory legs = _legs3();
        uint256 eth0 = executor.balance;
        _exec(legs);
        assertEq(rhRouter.count(), 2); // ONE CCIP message per stock, not per buy
        assertEq(tsla.balanceOf(address(vault)), 0.275e18);
        assertEq(nvda.balanceOf(address(vault)), 5.2e18);
        assertEq(usdg.balanceOf(address(router)), 0);
        assertEq(usdg.balanceOf(executor), 0.22e6); // the legs' costs, in USDG
        assertEq(executor.balance, eth0 - 2 * rhRouter.fee()); // exactly the CCIP fees: the rest came back
        for (uint64 i; i < 3; i++) assertEq(router.pending(i), bytes32(0));

        // Arc: deposit 0 = alice + bob (TSLA), deposit 1 = carol (NVDA)
        MirrorBatchCourier.Leg[] memory t = new MirrorBatchCourier.Leg[](2);
        t[0] = MirrorBatchCourier.Leg(0, alice, ref, 0.25e18);
        t[1] = MirrorBatchCourier.Leg(1, bob, ref, 0.025e18);
        _deliver(uTsla, 0, t, true);
        MirrorBatchCourier.Leg[] memory nv = new MirrorBatchCourier.Leg[](1);
        nv[0] = MirrorBatchCourier.Leg(2, carol, ref, 5.2e18);
        _deliver(uNvda, 1, nv, true);
        assertEq(uTsla.balanceOf(alice), 0.25e18);
        assertEq(uTsla.balanceOf(bob), 0.025e18);
        assertEq(uNvda.balanceOf(carol), 5.2e18);
        assertEq(uTsla.balanceOf(address(courier)), 0);
        // CCIP confirms both later: no second mint, supply == locked
        _carry(0);
        _carry(1);
        assertEq(uTsla.totalSupply(), tsla.balanceOf(address(vault)));
        assertEq(uNvda.totalSupply(), nvda.balanceOf(address(vault)));
        assertEq(hub.fastOutstanding(address(uTsla)), 0);
    }

    function test_past_the_fast_cap_the_ccip_mint_is_delivered_by_the_same_legs() public {
        MirrorQueueRouter.Buy memory a = _enqueue(alice, address(tsla), 30_000e6, 60e18, 1e6);
        MirrorQueueRouter.Leg[] memory legs = new MirrorQueueRouter.Leg[](1);
        legs[0] = _leg(a, 0, 61e18); // 61 > the 50 fast cap
        _exec(legs);
        MirrorBatchCourier.Leg[] memory t = new MirrorBatchCourier.Leg[](1);
        t[0] = MirrorBatchCourier.Leg(0, alice, ref, 61e18);
        Args memory f = _args(uTsla, 0, t, true);
        vm.expectRevert();
        courier.deliver(address(uTsla), 0, f.total, t, f.sig, f.dl, f.hs);
        Args memory c = _args(uTsla, 0, t, false);
        vm.expectRevert(MirrorBatchCourier.NotLanded.selector);
        courier.deliver(address(uTsla), 0, c.total, t, c.sig, c.dl, c.hs);
        _carry(0);
        _deliver(uTsla, 0, t, false);
        assertEq(uTsla.balanceOf(alice), 61e18);
    }

    function test_hub_instant_fee_comes_off_every_leg_pro_rata_and_sums_exactly() public {
        vm.prank(owner);
        hub.setFastFee(40, fees);
        MirrorQueueRouter.Leg[] memory legs = _legs3();
        _exec(legs);
        MirrorBatchCourier.Leg[] memory t = new MirrorBatchCourier.Leg[](2);
        t[0] = MirrorBatchCourier.Leg(0, alice, ref, 0.25e18);
        t[1] = MirrorBatchCourier.Leg(1, bob, address(0), 0.025e18); // mixed referrers: none for the hub mint
        _deliver(uTsla, 0, t, true);
        assertEq(uTsla.balanceOf(alice), 0.249e18);
        assertEq(uTsla.balanceOf(bob), 0.0249e18);
        assertEq(uTsla.balanceOf(fees), 0.0011e18);
        assertEq(uTsla.balanceOf(ref), 0);
        assertEq(uTsla.balanceOf(address(courier)), 0);
    }

    // ------------------------------------------------------------------ adversarial: the router

    function test_only_the_executor_runs_and_never_above_the_signed_cost() public {
        MirrorQueueRouter.Leg[] memory legs = _legs3();
        vm.expectRevert(MirrorQueueRouter.OnlyExecutor.selector);
        router.execute(legs);
        legs[0] = _leg(legs[0].b, 0.2e6 + 1, 0.25e18);
        vm.prank(executor);
        vm.expectRevert(MirrorQueueRouter.BadParams.selector);
        router.execute{value: 0.01 ether}(legs);
    }

    function test_a_tampered_buy_is_not_queued_and_a_buy_runs_once() public {
        MirrorQueueRouter.Leg[] memory legs = _legs3();
        MirrorQueueRouter.Leg[] memory one = new MirrorQueueRouter.Leg[](1);
        one[0] = legs[0];
        one[0].b.arcTo = carol; // the executor tries to deliver alice's buy to someone else
        vm.prank(executor);
        vm.expectRevert(abi.encodeWithSelector(MirrorQueueRouter.NotQueued.selector, uint64(0)));
        router.execute{value: 0.01 ether}(one);
        one[0].b.arcTo = alice;
        one[0].b.usdgIn += 1; // or spend more than she sent
        vm.prank(executor);
        vm.expectRevert(abi.encodeWithSelector(MirrorQueueRouter.NotQueued.selector, uint64(0)));
        router.execute{value: 0.01 ether}(one);
        one[0].b.usdgIn -= 1;
        _exec(one);
        vm.prank(executor);
        vm.expectRevert(abi.encodeWithSelector(MirrorQueueRouter.NotQueued.selector, uint64(0)));
        router.execute{value: 0.01 ether}(one);
    }

    function test_a_swap_spends_exactly_its_own_buy_never_the_queue() public {
        MirrorQueueRouter.Leg[] memory legs = _legs3(); // 1,110 USDG queued
        MirrorQueueRouter.Leg[] memory one = new MirrorQueueRouter.Leg[](1);
        one[0] = legs[1]; // bob's $10
        one[0].swap = abi.encodeCall(QAgg.swap, (500e6, address(tsla), 0.025e18, address(router))); // approval caps it
        vm.prank(executor);
        vm.expectRevert(abi.encodeWithSelector(MirrorQueueRouter.SwapFailed.selector, uint64(1)));
        router.execute{value: 0.01 ether}(one);
        one[0].swap = abi.encodeCall(QAgg.swap, (5e6, address(tsla), 0.025e18, address(router))); // spends less
        vm.prank(executor);
        vm.expectRevert(abi.encodeWithSelector(MirrorQueueRouter.SwapFailed.selector, uint64(1)));
        router.execute{value: 0.01 ether}(one);
    }

    function test_too_little_stock_reverts_the_run_and_stock_sent_elsewhere_counts_as_none() public {
        MirrorQueueRouter.Leg[] memory legs = _legs3();
        MirrorQueueRouter.Leg[] memory one = new MirrorQueueRouter.Leg[](1);
        one[0] = _leg(legs[0].b, 0, 0.2399e18);
        vm.prank(executor);
        vm.expectRevert(abi.encodeWithSelector(MirrorQueueRouter.Slippage.selector, uint64(0), 0.2399e18, 0.24e18));
        router.execute{value: 0.01 ether}(one);
        one[0].swap = abi.encodeCall(QAgg.swap, (100e6, address(tsla), 1e18, executor)); // stock to the executor
        vm.prank(executor);
        vm.expectRevert(abi.encodeWithSelector(MirrorQueueRouter.Slippage.selector, uint64(0), 0, 0.24e18));
        router.execute{value: 0.01 ether}(one);
    }

    function test_refund_anyone_after_the_deadline_executor_any_time_never_twice() public {
        MirrorQueueRouter.Leg[] memory legs = _legs3();
        MirrorQueueRouter.Buy[] memory bs = new MirrorQueueRouter.Buy[](1);
        bs[0] = legs[0].b;
        vm.expectRevert(abi.encodeWithSelector(MirrorQueueRouter.NotExpired.selector, uint64(0)));
        router.refund(bs);
        bs[0].refundTo = carol; // a refund only ever goes to the committed address
        vm.warp(block.timestamp + 601);
        vm.expectRevert(abi.encodeWithSelector(MirrorQueueRouter.NotQueued.selector, uint64(0)));
        router.refund(bs);
        bs[0].refundTo = alice;
        // expired: no longer executable
        MirrorQueueRouter.Leg[] memory one = new MirrorQueueRouter.Leg[](1);
        one[0] = legs[0];
        vm.prank(executor);
        vm.expectRevert(abi.encodeWithSelector(MirrorQueueRouter.Expired.selector, uint64(0)));
        router.execute{value: 0.01 ether}(one);
        router.refund(bs); // anyone
        assertEq(usdg.balanceOf(alice), 100e6);
        vm.expectRevert(abi.encodeWithSelector(MirrorQueueRouter.NotQueued.selector, uint64(0)));
        router.refund(bs);
        // the executor cancels a buy it can't fill at once, to its buyer
        bs[0] = legs[1].b;
        vm.prank(executor);
        router.refund(bs);
        assertEq(usdg.balanceOf(bob), 10e6);
        assertEq(usdg.balanceOf(address(router)), 1_000e6); // carol's alone
    }

    function test_enqueue_refuses_what_could_never_run() public {
        usdg.mint(solver, 10e6);
        vm.startPrank(solver);
        usdg.approve(address(router), type(uint256).max);
        vm.expectRevert(MirrorQueueRouter.BadParams.selector);
        router.enqueue(address(tsla), 10e6, 1, 0, alice, alice, ref, 59, 0); // ttl too short
        vm.expectRevert(MirrorQueueRouter.BadParams.selector);
        router.enqueue(address(tsla), 10e6, 1, 0, alice, alice, ref, 3601, 0); // too long
        vm.expectRevert(MirrorQueueRouter.BadParams.selector);
        router.enqueue(address(tsla), 10e6, 0, 0, alice, alice, ref, 600, 0); // no minimum
        vm.expectRevert(MirrorQueueRouter.BadParams.selector);
        router.enqueue(address(tsla), 10e6, 1, 10e6, alice, alice, ref, 600, 0); // cost >= amount
        vm.expectRevert(MirrorQueueRouter.BadParams.selector);
        router.enqueue(address(tsla), 10e6, 1, 0, address(0), alice, ref, 600, 0);
        vm.expectRevert(MirrorQueueRouter.BadParams.selector);
        router.enqueue(address(tsla), 10e6, 1, 0, alice, address(0), ref, 600, 0);
        vm.stopPrank();
    }

    function test_an_unlisted_stock_never_runs_and_is_refunded_in_full() public {
        MirrorQueueRouter.Buy memory b = _enqueue(alice, address(usdg), 10e6, 1, 0.2e6); // USDG isn't a vault token
        MirrorQueueRouter.Leg[] memory one = new MirrorQueueRouter.Leg[](1);
        one[0] = MirrorQueueRouter.Leg(b, 0, abi.encodeCall(QAgg.swap, (10e6, address(tsla), 1, address(router))));
        vm.prank(executor);
        vm.expectRevert(); // the swap measures 0 of `usdg` bought, or the vault refuses it: either way nothing moves
        router.execute{value: 0.01 ether}(one);
        MirrorQueueRouter.Buy[] memory bs = new MirrorQueueRouter.Buy[](1);
        bs[0] = b;
        vm.prank(executor);
        router.refund(bs);
        assertEq(usdg.balanceOf(alice), 10e6);
    }

    function test_a_route_calling_back_into_the_router_reverts() public {
        MirrorQueueRouter.Leg[] memory legs = _legs3();
        MirrorQueueRouter.Buy[] memory bs = new MirrorQueueRouter.Buy[](1);
        bs[0] = legs[2].b;
        agg.setHook(address(router), abi.encodeCall(MirrorQueueRouter.refund, (bs)));
        MirrorQueueRouter.Leg[] memory one = new MirrorQueueRouter.Leg[](1);
        one[0] = legs[0];
        vm.prank(executor);
        vm.expectRevert(); // ReentrancyGuardReentrantCall
        router.execute{value: 0.01 ether}(one);
        agg.setHook(address(router), abi.encodeCall(MirrorQueueRouter.enqueue, (address(tsla), 1e6, 1, 0, carol, carol, ref, 600, 0)));
        vm.prank(executor);
        vm.expectRevert();
        router.execute{value: 0.01 ether}(one);
    }

    function test_donations_dont_leak_into_buys_and_eth_left_goes_back() public {
        usdg.mint(address(router), 5e6); // stray USDG: no buy can spend it (exact-spend check)
        vm.deal(address(router), 0.5 ether);
        MirrorQueueRouter.Leg[] memory legs = _legs3();
        uint256 e0 = executor.balance;
        _exec(legs);
        assertEq(usdg.balanceOf(address(router)), 5e6);
        assertEq(executor.balance, e0 + 0.5 ether - 2 * rhRouter.fee());
    }

    function test_too_little_eth_for_the_ccip_fee_reverts_the_run() public {
        MirrorQueueRouter.Leg[] memory legs = _legs3();
        uint256 fee = rhRouter.fee();
        vm.prank(executor);
        vm.expectRevert();
        router.execute{value: fee}(legs); // two stocks, two fees
    }

    // ------------------------------------------------------------------ adversarial: the courier

    function test_courier_legs_must_sum_to_the_deposit_and_match_the_voucher() public {
        _exec(_legs3());
        MirrorBatchCourier.Leg[] memory t = new MirrorBatchCourier.Leg[](2);
        t[0] = MirrorBatchCourier.Leg(0, alice, ref, 0.25e18);
        t[1] = MirrorBatchCourier.Leg(1, bob, ref, 0.025e18);
        uint64 dl = uint64(block.timestamp + 10 minutes);
        bytes memory hs = _sig2(hub.fastDigest(address(uTsla), address(courier), 0.275e18, 0, dl));
        bytes memory sig = _sig2(this.courierDigest(address(uTsla), 0, 0.275e18, t));
        // a total that isn't the legs' sum
        vm.expectRevert(MirrorBatchCourier.BadLegs.selector);
        courier.deliver(address(uTsla), 0, 0.3e18, t, sig, dl, hs);
        // the same signed total, legs reshuffled toward one buyer
        MirrorBatchCourier.Leg[] memory u = new MirrorBatchCourier.Leg[](2);
        u[0] = MirrorBatchCourier.Leg(0, alice, ref, 0.275e18 - 1);
        u[1] = MirrorBatchCourier.Leg(1, bob, ref, 1);
        vm.expectRevert(MirrorBatchCourier.BadVoucher.selector);
        courier.deliver(address(uTsla), 0, 0.275e18, u, sig, dl, hs);
        // one key alone (a stolen server key) is not a quorum
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(k1, this.courierDigest(address(uTsla), 0, 0.275e18, u));
        vm.expectRevert(MirrorBatchCourier.BadVoucher.selector);
        courier.deliver(address(uTsla), 0, 0.275e18, u, abi.encodePacked(r, s, v), dl, hs);
        courier.deliver(address(uTsla), 0, 0.275e18, t, sig, dl, hs);
        vm.expectRevert(MirrorBatchCourier.AlreadyDelivered.selector);
        courier.deliver(address(uTsla), 0, 0.275e18, t, sig, dl, hs);
    }

    function test_a_frozen_buyer_doesnt_block_the_others_and_claims_later() public {
        _exec(_legs3());
        vm.prank(guardian);
        hub.setFrozen(bob, true);
        MirrorBatchCourier.Leg[] memory t = new MirrorBatchCourier.Leg[](2);
        t[0] = MirrorBatchCourier.Leg(0, alice, ref, 0.25e18);
        t[1] = MirrorBatchCourier.Leg(1, bob, ref, 0.025e18);
        _deliver(uTsla, 0, t, true);
        assertEq(uTsla.balanceOf(alice), 0.25e18);
        assertEq(courier.held(address(uTsla), bob), 0.025e18);
        vm.expectRevert();
        courier.claim(address(uTsla), bob);
        vm.prank(guardian);
        hub.setFrozen(bob, false);
        courier.claim(address(uTsla), bob); // anyone may trigger it: it only goes to bob
        assertEq(uTsla.balanceOf(bob), 0.025e18);
        assertEq(courier.held(address(uTsla), bob), 0);
    }

    function test_owner_alone_cant_rescue_and_a_delivered_deposit_cant_be_rescued() public {
        // a deposit straight to the courier through the vault (no router buy): lands by CCIP, nobody can deliver it
        tsla.mint(carol, 1e18);
        vm.deal(carol, 1 ether);
        vm.startPrank(carol);
        tsla.approve(address(vault), 1e18);
        vault.deposit{value: rhRouter.fee()}(address(tsla), 1e18, address(courier));
        vm.stopPrank();
        _carry(0);
        vm.expectRevert(MirrorBatchCourier.OnlyOwner.selector);
        courier.flagRescue(0);
        vm.prank(owner);
        courier.flagRescue(0);
        vm.warp(block.timestamp + 7 days + 1);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(k1, courier.rescueDigest(0, owner));
        vm.prank(owner);
        vm.expectRevert(MirrorBatchCourier.BadVoucher.selector);
        courier.rescue(0, address(uTsla), 1e18, owner, abi.encodePacked(r, s, v));
        bytes memory both = _sig2(courier.rescueDigest(0, carol));
        vm.prank(owner);
        courier.rescue(0, address(uTsla), 1e18, carol, both);
        assertEq(uTsla.balanceOf(carol), 1e18);
    }

    /// The digest the app server and the cosigner sign (lib/server/mirrorFast.ts batchInner, cosigner/server.mjs
    /// batchDigest) is this one: the same constant is pinned in web/scripts/mirror-queue.test.mjs.
    function test_batch_digest_matches_the_offchain_signers() public {
        vm.chainId(5042);
        vm.etch(address(0xc0c0), address(courier).code);
        MirrorBatchCourier.Leg[] memory legs = new MirrorBatchCourier.Leg[](2);
        legs[0] = MirrorBatchCourier.Leg(7, address(0xa11ce), address(0), 0.25e18);
        legs[1] = MirrorBatchCourier.Leg(9, address(0xb0b), address(0xfef), 0.001e18);
        bytes32 d = this.digestAt(0x19927097ae160a8689604d847f8316fA5778Cd5D, 42, 0.251e18, legs);
        assertEq(d, 0x91fc944b9750c813bdffa5c068b63600cbabf96c3cc4cf6046f5a0b095e5d643);
    }

    function digestAt(address t, uint64 id, uint256 total, MirrorBatchCourier.Leg[] calldata legs) external view returns (bytes32) {
        return MirrorBatchCourier(address(0xc0c0)).digest(t, id, total, legs);
    }

    function test_gas_profile() public {
        MirrorQueueRouter.Leg[] memory legs = _legs3();
        MirrorQueueRouter.Leg[] memory one = new MirrorQueueRouter.Leg[](1);
        one[0] = legs[1];
        uint256 g = gasleft();
        _exec(one);
        emit log_named_uint("execute 1 leg (fake swap, mock CCIP)", g - gasleft());
        MirrorQueueRouter.Leg[] memory two = new MirrorQueueRouter.Leg[](2);
        two[0] = legs[0];
        two[1] = legs[2];
        g = gasleft();
        _exec(two);
        emit log_named_uint("execute 2 legs, 2 stocks", g - gasleft());
    }
}
