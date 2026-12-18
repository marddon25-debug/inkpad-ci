// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {StockRouteBase} from "./StockRouteBase.sol";
import {RhStockRoute} from "../../src/stockroute/RhStockRoute.sol";
import {RhBoxBase} from "../../src/stockroute/RhBoxBase.sol";
import {RhBuyBox} from "../../src/stockroute/RhBuyBox.sol";
import {RhSellBox} from "../../src/stockroute/RhSellBox.sol";
import {
    BuyOrder,
    SellOrder,
    Venue,
    VENUE_GENERIC,
    VENUE_KYBER,
    KIND_BUY,
    KIND_SELL,
    KIND_HOME,
    ACTION_PAY_TO_EVM,
    ACTION_LAYERSWAP
} from "../../src/stockroute/lib/Types.sol";
import {MockToken, MockHypMailbox, KyberShim, kyberWrap} from "./StockRouteMocks.sol";

/// A generic venue that, before swapping honestly, runs a list of side calls (re-entry attempts, deliveries, ETH pushes)
/// and records which of them succeeded.
contract HostileVenue is KyberShim {
    struct Side {
        address target;
        bytes data;
        uint256 value;
    }

    Side[] internal sides;
    bool[] public okAt;

    receive() external payable {}

    function setSides(Side[] memory s) external {
        delete sides;
        for (uint256 i; i < s.length; ++i) {
            sides.push(s[i]);
        }
    }

    function sideCount() external view returns (uint256) {
        return sides.length;
    }

    function swap(address tokenIn, address tokenOut, uint256 pull, uint256 pay, address to) external {
        delete okAt;
        for (uint256 i; i < sides.length; ++i) {
            (bool ok,) = sides[i].target.call{value: sides[i].value}(sides[i].data);
            okAt.push(ok);
        }
        if (pull != 0) IERC20(tokenIn).transferFrom(msg.sender, address(this), pull);
        if (pay != 0) MockToken(tokenOut).mint(to, pay);
    }
}

/// Reviewer A: money flow inside the boxes (RhBoxBase / RhBuyBox / RhSellBox / RhHomeBox / KyberCheck / generic venue).
contract ReviewATest is StockRouteBase {
    uint8 constant HOSTILE_ID = 9;
    HostileVenue hostile;
    uint64 seqCtr;

    function setUp() public override {
        super.setUp();
        hostile = new HostileVenue();
        vm.deal(address(hostile), 10 ether);
        vm.prank(owner);
        route.addVenue(HOSTILE_ID, Venue(address(hostile), address(hostile), VENUE_KYBER, true)); // round 2 L-3: Kyber only
    }

    function _hostileRoute(address tokenIn, address tokenOut, uint256 pull, uint256 pay, address to)
        internal
        pure
        returns (bytes memory)
    {
        return kyberWrap(tokenIn, tokenOut, pull, to, abi.encodeCall(HostileVenue.swap, (tokenIn, tokenOut, pull, pay, to)));
    }

    function _payBody(uint8 kind, bytes memory order, address payTo) internal returns (bytes memory) {
        return abi.encode(kind, order, ACTION_PAY_TO_EVM, payTo, bytes32(0), address(0), uint256(0), uint64(0), ++seqCtr);
    }

    function _noAllowance(address box) internal view {
        address[7] memory spenders =
            [address(kyber), address(generic), address(hostile), usdgRouter, nvdaRouter, address(depository), address(route)];
        for (uint256 i; i < spenders.length; ++i) {
            assertEq(usdg.allowance(box, spenders[i]), 0, "usdg allowance left");
            assertEq(nvda.allowance(box, spenders[i]), 0, "nvda allowance left");
        }
    }

    // ───────────────────────────── re-entry from a venue ─────────────────────────────

    /// A hostile (allowlisted) venue tries every factory entry that moves box value, plus a rescue `handle` through the
    /// mailbox, in the middle of a keeper buy. None may succeed; the buy itself must still complete.
    function test_A1_venue_reentry_into_every_value_moving_entry_is_blocked() public {
        BuyOrder memory a = _buyOrder(10e6);
        a.deadline = uint64(vm.getBlockTimestamp() + 5 hours);
        address boxA = route.buyBoxOf(a);
        _fund(boxA, 20e6);

        BuyOrder memory b = _buyOrder(5e6);
        b.salt = bytes32(uint256(0xb));
        b.deadline = uint64(vm.getBlockTimestamp() + 1);
        address boxB = route.buyBoxOf(b);
        _fund(boxB, 7e6);
        vm.warp(vm.getBlockTimestamp() + 2);
        // b expired: arm a rescue for it, ready after the delay
        mailbox.inbound(SN, USER, address(route), _payBody(KIND_BUY, abi.encode(b), stranger));
        vm.warp(vm.getBlockTimestamp() + 2 hours + 1);

        address home = route.homeBoxOf(USER);
        usdg.mint(home, 3e6);

        bytes memory rescue2 = mailbox.messageFrom(SN, USER, address(route), _payBody(KIND_HOME, abi.encode(USER), stranger));

        HostileVenue.Side[] memory s = new HostileVenue.Side[](7);
        s[0] = HostileVenue.Side(address(route), abi.encodeCall(RhStockRoute.refundBuy, (b)), FEE);
        s[1] = HostileVenue.Side(address(route), abi.encodeCall(RhStockRoute.sweepBuy, (b, address(usdg))), FEE);
        s[2] = HostileVenue.Side(address(route), abi.encodeCall(RhStockRoute.flushHome, (USER, address(usdg))), FEE);
        s[3] = HostileVenue.Side(
            address(route), abi.encodeCall(RhStockRoute.executeRescue, (KIND_BUY, abi.encode(b), new address[](0))), 0
        );
        s[4] = HostileVenue.Side(address(mailbox), abi.encodeCall(MockHypMailbox.process, ("", rescue2)), 0);
        uint256 amountIn = _amountIn(a, 20e6);
        s[5] = HostileVenue.Side(
            address(route),
            abi.encodeCall(
                RhStockRoute.openAndBuy,
                (a, HOSTILE_ID, amountIn, _hostileRoute(address(usdg), address(nvda), amountIn, amountIn * PAR / 1e18, boxA))
            ),
            FEE
        );
        s[6] = HostileVenue.Side(address(route), abi.encodeCall(RhStockRoute.returnSell, (_sellOrder(1, 1, 1))), FEE);
        hostile.setSides(s);

        vm.prank(keeperA);
        route.openAndBuy{value: FEE}(
            a, HOSTILE_ID, amountIn, _hostileRoute(address(usdg), address(nvda), amountIn, amountIn * PAR / 1e18, boxA)
        );
        for (uint256 i; i < s.length; ++i) {
            assertFalse(hostile.okAt(i), "a re-entrant call moved value");
        }
        assertEq(RhBuyBox(payable(boxA)).state(), 1);
        assertEq(usdg.balanceOf(boxB), 7e6, "the other box is untouched");
        assertEq(usdg.balanceOf(home), 3e6, "the home box is untouched");
        assertEq(usdg.balanceOf(stranger), 0);
        _noAllowance(boxA);
    }

    /// A venue that delivers a pending (legit) release into the same sell box mid-swap: the box still sells exactly
    /// o.amount, the extra token waits for sweep, and the floor is judged on the USDG delta.
    function test_A2_release_landing_mid_swap_is_kept_for_the_user() public {
        nvda.mint(nvdaRouter, 10e18);
        SellOrder memory o = _sellOrder(1e18, 99e6, 98e6);
        address box = route.sellBoxOf(o);
        _release(SN_NVDA, nvdaRouter, box, 1e18);
        // a second burn by the same user to the same box, relayed by the venue during the swap
        bytes memory m =
            mailbox.messageFrom(SN, SN_NVDA, nvdaRouter, abi.encodePacked(bytes32(uint256(uint160(box))), uint256(5e17)));
        HostileVenue.Side[] memory s = new HostileVenue.Side[](1);
        s[0] = HostileVenue.Side(address(mailbox), abi.encodeCall(MockHypMailbox.process, ("", m)), 0);
        hostile.setSides(s);
        vm.prank(keeperA);
        route.openAndSell(o, HOSTILE_ID, _hostileRoute(address(nvda), address(usdg), 1e18, 100e6, box));
        assertTrue(hostile.okAt(0));
        assertEq(nvda.balanceOf(box), 5e17, "only o.amount was sold");
        assertEq(usdg.balanceOf(lsReceiver), 98e6);
        vm.prank(keeperA);
        route.sweepSell{value: FEE}(o, address(nvda));
        (address from, bytes32 to, uint256 amount) = _lastWarp();
        assertEq(from, nvdaRouter);
        assertEq(to, USER);
        assertEq(amount, 5e17);
        _noAllowance(box);
    }

    // ───────────────────────────── allowances, ETH, fee caps ─────────────────────────────

    function test_A3_no_allowance_left_after_any_path() public {
        // buy (kyber) + sweep
        BuyOrder memory o = _buyOrder(10e6);
        address box = route.buyBoxOf(o);
        _fund(box, 20e6);
        _buy(o);
        _fund(box, 1e6);
        vm.prank(keeperA);
        route.sweepBuy{value: FEE}(o, address(usdg));
        _noAllowance(box);
        // refund
        BuyOrder memory r = _buyOrder(10e6);
        r.salt = bytes32(uint256(2));
        address rbox = route.buyBoxOf(r);
        _fund(rbox, 20e6);
        vm.warp(r.deadline + GRACE + 1);
        route.refundBuy{value: FEE}(r);
        _noAllowance(rbox);
        // sell (generic) with surplus bridge
        nvda.mint(nvdaRouter, 10e18);
        SellOrder memory so = _sellOrder(1e18, 99e6, 98e6);
        address sbox = route.sellBoxOf(so);
        _release(SN_NVDA, nvdaRouter, sbox, 1e18);
        vm.prank(keeperA);
        route.openAndSell{value: FEE}(so, DELTA_ID, _genericRoute(address(nvda), address(usdg), 1e18, 100e6, sbox));
        _noAllowance(sbox);
        // return
        SellOrder memory rs = _sellOrder(1e18, 99e6, 98e6);
        rs.salt = bytes32(uint256(3));
        address rsbox = route.sellBoxOf(rs);
        _release(SN_NVDA, nvdaRouter, rsbox, 1e18);
        vm.warp(rs.deadline + GRACE + 1);
        route.returnSell{value: FEE}(rs);
        _noAllowance(rsbox);
        // flush + layerswap rescue on the home box
        address home = route.homeBoxOf(USER);
        usdg.mint(home, 30e6);
        vm.prank(keeperA);
        route.flushHome{value: FEE}(USER, address(usdg));
        _noAllowance(home);
        usdg.mint(home, 30e6);
        uint64 exp = uint64(vm.getBlockTimestamp() + 5 hours);
        mailbox.inbound(
            SN,
            USER,
            address(route),
            abi.encode(KIND_HOME, abi.encode(USER), ACTION_LAYERSWAP, address(0), bytes32(uint256(7)), lsReceiver, 30e6, exp, ++seqCtr)
        );
        vm.warp(vm.getBlockTimestamp() + 2 hours);
        route.executeRescue(KIND_HOME, abi.encode(USER), new address[](0));
        _noAllowance(home);
    }

    /// ETH a venue pushes into the box mid-swap goes to the keeper; ETH that was in the box before stays.
    function test_A4_eth_pushed_by_a_venue_never_takes_the_boxs_own_eth() public {
        BuyOrder memory o = _buyOrder(10e6);
        address box = route.buyBoxOf(o);
        _fund(box, 20e6);
        vm.deal(box, 1 ether);
        HostileVenue.Side[] memory s = new HostileVenue.Side[](1);
        s[0] = HostileVenue.Side(box, "", 0.5 ether);
        hostile.setSides(s);
        uint256 amountIn = _amountIn(o, 20e6);
        uint256 k0 = keeperA.balance;
        vm.prank(keeperA);
        route.openAndBuy{value: FEE}(
            o, HOSTILE_ID, amountIn, _hostileRoute(address(usdg), address(nvda), amountIn, amountIn * PAR / 1e18, box)
        );
        assertTrue(hostile.okAt(0));
        assertEq(box.balance, 1 ether, "pre-existing box ETH stays");
        assertEq(keeperA.balance, k0 - FEE + 0.5 ether);
    }

    /// An order that names a keeper fee above the immutable cap: the buy refuses it and a refund pays at most the cap.
    function test_A5_refund_keeper_fee_is_capped_by_the_immutable() public {
        BuyOrder memory o = _buyOrder(10e6);
        o.keeperFee = 5e6;
        address box = route.buyBoxOf(o);
        _fund(box, 20e6);
        vm.prank(keeperA);
        vm.expectRevert(RhBoxBase.BadOrder.selector);
        route.openAndBuy{value: FEE}(o, KYBER_ID, 10e6, _kyberRoute(address(usdg), address(nvda), 10e6, box));
        vm.warp(o.deadline + GRACE + 1);
        vm.prank(stranger);
        route.refundBuy{value: FEE}(o);
        assertEq(usdg.balanceOf(stranger), route.MAX_KEEPER_FEE());
        (,, uint256 amount) = _lastWarp();
        assertEq(amount, 20e6 - route.MAX_KEEPER_FEE());
    }

    /// lsAll deposits the sale's net proceeds, never a donation that was already in the box; the donation is surplus.
    function test_A6_lsAll_deposits_net_of_the_sale_only() public {
        nvda.mint(nvdaRouter, 10e18);
        SellOrder memory o = _sellOrder(1e18, 99e6, 98e6);
        o.lsAll = true;
        address box = route.sellBoxOf(o);
        _release(SN_NVDA, nvdaRouter, box, 1e18);
        usdg.mint(box, 3e6); // donation
        vm.prank(keeperA);
        route.openAndSell{value: FEE}(o, DELTA_ID, _genericRoute(address(nvda), address(usdg), 1e18, 100e6, box));
        assertEq(depository.depAt(depository.count() - 1).amount, 100e6 - o.keeperFee);
        (address from, bytes32 to, uint256 amount) = _lastWarp();
        assertEq(from, usdgRouter);
        assertEq(to, USER);
        assertEq(amount, 3e6, "the donation went home as surplus");
        assertEq(usdg.balanceOf(box), 0);
    }

    // ───────────────────────────── address spaces ─────────────────────────────

    function testFuzz_A7_buy_sell_home_box_address_spaces_are_disjoint(bytes32 salt, uint256 amt, uint256 u) public view {
        bytes32 user = bytes32(bound(u, 1, 2 ** 251 - 1));
        BuyOrder memory b = _buyOrder(amt % 1e12);
        b.snUser = user;
        b.salt = salt;
        SellOrder memory s = _sellOrder(amt % 1e24, 1, 1);
        s.snUser = user;
        s.salt = salt;
        address bb = route.buyBoxOf(b);
        address sb = route.sellBoxOf(s);
        address hb = route.homeBoxOf(user);
        assertTrue(bb != sb && bb != hb && sb != hb);
        // a buy salt fed to the sell or home implementation never lands on the buy box
        assertTrue(route.homeBoxOf(route.buyHash(b)) != bb);
    }

    // ───────────────────────────── donations never block the exits ─────────────────────────────

    function test_A8_donations_never_block_refund_return_or_sweep() public {
        // buy box with a stock donation: refund still works, the stock is swept after
        BuyOrder memory o = _buyOrder(10e6);
        address box = route.buyBoxOf(o);
        _fund(box, 20e6);
        nvda.mint(nvdaRouter, 1e18);
        nvda.mint(box, 1e15);
        vm.warp(o.deadline + GRACE + 1);
        route.refundBuy{value: FEE}(o);
        route.sweepBuy{value: FEE}(o, address(nvda));
        assertEq(nvda.balanceOf(box), 0);
        assertEq(usdg.balanceOf(box), 0);
        // sell box with a USDG donation: return still works, the USDG is swept after
        SellOrder memory s = _sellOrder(1e18, 99e6, 98e6);
        address sbox = route.sellBoxOf(s);
        nvda.mint(nvdaRouter, 10e18);
        _release(SN_NVDA, nvdaRouter, sbox, 1e18);
        usdg.mint(sbox, 2e6);
        vm.warp(s.deadline + GRACE + 1);
        route.returnSell{value: FEE}(s);
        route.sweepSell{value: FEE}(s, address(usdg));
        assertEq(nvda.balanceOf(sbox), 0);
        assertEq(usdg.balanceOf(sbox), 0);
    }
}
