// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {MirrorVaultEvm} from "../src/mirror/MirrorVaultEvm.sol";
import {MirrorRelay} from "../src/mirror/MirrorRelay.sol";
import {MirrorHubEvm} from "../src/mirror/MirrorHubEvm.sol";
import {MirrorToken} from "../src/mirror/MirrorToken.sol";
import {MirrorDesk} from "../src/mirror/MirrorDesk.sol";
import {MirrorOracle} from "../src/mirror/MirrorOracle.sol";
import {MirrorExpress} from "../src/mirror/MirrorExpress.sol";
import {RateLimit} from "../src/mirror/RateLimit.sol";
import {ChainRouter, StockToken, one} from "./MirrorEvm.t.sol";
import {Usdc6} from "./MirrorExpress.t.sol";
import {OneKey} from "./QuorumKit.sol";

/// Express v3 bot-filled buys ("escrow + bot, fee-insured"): a buy with no stock here waits in escrow
/// at the fill fee; the operator draws its principal under the daily limit and insurance cover, buys and
/// locks the real stock, fast-mints it to the Express and fills the order. A drawn order that times out
/// is refunded in full from insurance (an IOU for what insurance can't pay yet).
contract MirrorExpressFillTest is Test {
    uint64 constant RH = 6180753054346818345;
    uint64 constant BASE = 15971525489660198786;
    uint64 constant ARC = 6370580034781731079;

    ChainRouter rhRouter;
    ChainRouter baseRouter;
    ChainRouter arcRouter;
    MirrorVaultEvm vault;
    MirrorRelay relay;
    MirrorHubEvm hub;
    StockToken aapl;
    MirrorToken uni;
    MirrorOracle oracle;
    MirrorDesk desk;
    MirrorExpress ex;
    Usdc6 usdc;
    address owner = makeAddr("owner");
    address op = makeAddr("operator");
    address fees = makeAddr("fees");
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    uint256 signerKey = 0x5157;

    function setUp() public {
        rhRouter = new ChainRouter();
        baseRouter = new ChainRouter();
        arcRouter = new ChainRouter();
        vault = new MirrorVaultEvm(address(rhRouter), BASE, owner);
        relay = new MirrorRelay(address(baseRouter), RH, ARC, owner);
        hub = new MirrorHubEvm(address(arcRouter), BASE, owner, owner);
        aapl = new StockToken();
        usdc = new Usdc6();
        oracle = new MirrorOracle(owner, owner, owner);
        address[] memory hubs = new address[](1);
        hubs[0] = address(hub);
        vm.startPrank(owner);
        vault.wireRelay(address(relay));
        relay.wire(address(vault), address(hub));
        hub.wireRelay(address(relay));
        vault.listToken(address(aapl), 0.01e18);
        uni = MirrorToken(hub.listStock("Uni Apple", "UniAAPL", 18, address(aapl)));
        hub.setMintLimit(address(uni), 1_000e18, 1e18);
        hub.setFastSigner(address(new OneKey(vm.addr(signerKey))));
        hub.setFastCap(address(uni), 50e18);
        vault.setReleaseLimit(address(aapl), 1_000e18, 1e18);
        oracle.configure(one(address(uni)), 1 hours);
        oracle.confirmPrice(address(uni), 200e8, uint64(block.timestamp)); // $200 a share
        desk = new MirrorDesk(address(usdc), hubs, owner, owner, owner, 30, address(oracle));
        ex = new MirrorExpress(address(usdc), address(oracle), address(desk), owner, op, op, fees, 40, 10_000e6);
        ex.list(one(address(uni)), true);
        ex.setOperatorLimit(5_000e6, 1e6);
        ex.setFill(300, 5_000, 5_000, 2_000e6); // 3%: half drawn for route costs, half of the rest insurance; $2k beyond cover
        vm.stopPrank();
        vm.deal(address(relay), 1 ether);
        vm.deal(op, 1 ether);
        aapl.mint(op, 100e18); // what the operator buys on Robinhood with the drawn USDC
        for (uint256 i; i < 2; i++) {
            address u = i == 0 ? alice : bob;
            usdc.mint(u, 10_000e6);
            vm.startPrank(u);
            desk.attest();
            usdc.approve(address(ex), type(uint256).max);
            uni.approve(address(ex), type(uint256).max);
            vm.stopPrank();
        }
        usdc.mint(op, 10_000e6);
        vm.prank(op);
        usdc.approve(address(ex), type(uint256).max);
    }

    function _wait(address u, uint256 usdcIn) internal returns (uint256 id) {
        vm.prank(u);
        id = ex.buy(address(uni), usdcIn, 0, true);
    }

    /// The bot: real AAPL into the vault for the Express, then the fast voucher mints it there at once.
    function _fill(uint256 amount, uint256 settleId) internal {
        uint64 depId = uint64(rhRouter.count());
        vm.startPrank(op);
        aapl.approve(address(vault), amount);
        vault.deposit{value: 0.002 ether}(address(aapl), amount, address(ex));
        vm.stopPrank();
        uint64 deadline = uint64(block.timestamp + 10 minutes);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerKey, hub.fastDigest(address(uni), address(ex), amount, depId, deadline));
        vm.prank(op);
        ex.fastMint(address(uni), amount, depId, deadline, abi.encodePacked(r, s, v), settleId);
    }

    function _reprice() internal {
        vm.prank(owner);
        oracle.confirmPrice(address(uni), 200e8, uint64(block.timestamp));
    }

    function _owed(uint256 id) internal view returns (uint128 owed) {
        (,,,,,,, owed,,) = ex.orders(id);
    }

    function test_waiting_buy_is_drawn_filled_by_fast_mint_and_feeds_insurance() public {
        (uint256 qOut, uint256 qFee, bool instant) = ex.quoteBuy(address(uni), 1_000e6);
        assertFalse(instant);
        assertEq(qFee, 30e6); // 3% fill fee, not the 0.40% instant fee
        assertEq(qOut, 4.85e18); // $970 at $200
        uint256 id = _wait(alice, 1_000e6);
        assertEq(_owed(id), qOut);

        vm.prank(op);
        ex.draw(id);
        assertEq(usdc.balanceOf(op), 10_985e6); // $970 principal + $15 (half the fee) for the route
        assertEq(ex.drawnOut(), 985e6);
        assertEq(ex.freeUsdc(), 0); // the fee still here is tied to the order

        _fill(4.85e18, id);
        assertEq(uni.balanceOf(alice), 4.85e18);
        assertEq(ex.drawnOut(), 0);
        assertEq(ex.insurance(), 7.5e6);
        assertEq(usdc.balanceOf(fees), 7.5e6);
        assertEq(ex.freeUsdc(), 0);
        // CCIP confirms the fast mint later without a second mint
        arcRouter.deliver(address(hub), BASE, address(relay), _carried());
        assertEq(uni.totalSupply(), 4.85e18);
    }

    function _carried() internal returns (bytes memory) {
        ChainRouter.Sent memory a = rhRouter.last();
        baseRouter.deliver(address(relay), RH, address(vault), a.data);
        return baseRouter.last().data;
    }

    function test_drawn_order_that_never_fills_is_refunded_in_full_from_insurance() public {
        vm.prank(bob);
        ex.fundInsurance(1_000e6);
        uint256 id = _wait(alice, 1_000e6);
        vm.prank(op);
        ex.draw(id); // the bot takes $985 and (say) the route fails
        uint256 before = usdc.balanceOf(alice);
        vm.warp(block.timestamp + 3 hours);
        vm.prank(alice);
        ex.cancel(id);
        assertEq(usdc.balanceOf(alice) - before, 1_000e6); // all of it: $15 still here + $985 insurance
        assertEq(ex.insurance(), 15e6);
        assertEq(ex.drawnOut(), 0);
        // the stock lands late: it's insurance's (never free), sold home by the operator
        _reprice();
        _fill(4.85e18, type(uint256).max);
        assertEq(ex.freeTokens(address(uni)), 0);
        assertEq(ex.lateOwed(address(uni)), 4.85e18);
        vm.prank(bob);
        vm.expectRevert(MirrorExpress.NotInstant.selector);
        ex.buy(address(uni), 500e6, 0, false);
    }

    function test_insurance_short_leaves_an_iou_paid_as_it_refills() public {
        uint256 id = _wait(alice, 1_000e6); // no insurance yet: drawn on maxUncovered
        vm.prank(op);
        ex.draw(id);
        vm.warp(block.timestamp + 3 hours);
        uint256 before = usdc.balanceOf(alice);
        vm.prank(alice);
        ex.cancel(id);
        assertEq(usdc.balanceOf(alice) - before, 15e6);
        assertEq(ex.iou(alice), 985e6);
        assertEq(ex.drawRoom(), 2_000e6 - 0); // insurance 0, IOUs don't add room
        vm.prank(op);
        ex.fundInsurance(985e6); // the bot returns what it drew
        assertEq(ex.drawRoom(), 2_000e6); // still all owed to alice
        vm.prank(alice);
        ex.claimIou(alice);
        assertEq(usdc.balanceOf(alice) - before, 1_000e6);
        assertEq(ex.iouTotal(), 0);
        assertEq(ex.insurance(), 0);
    }

    function test_draws_are_bounded_by_cover_daily_limit_window_halt_and_role() public {
        uint256 a = _wait(alice, 2_000e6);
        uint256 b = _wait(bob, 1_000e6);
        vm.expectRevert(MirrorExpress.OnlyOperator.selector);
        vm.prank(bob);
        ex.draw(a);
        vm.prank(op);
        ex.draw(a); // $1,970 of the $2,000 uncovered room
        vm.prank(op);
        vm.expectRevert(abi.encodeWithSelector(MirrorExpress.NotCovered.selector, 30e6));
        ex.draw(b);
        vm.prank(owner);
        ex.setFill(300, 5_000, 5_000, 10_000e6);
        vm.prank(owner);
        ex.setHalted(true);
        vm.prank(op);
        vm.expectRevert(MirrorExpress.IsHalted.selector);
        ex.draw(b);
        vm.prank(owner);
        ex.setHalted(false);
        vm.warp(block.timestamp + 3 hours - 29 minutes);
        vm.prank(op);
        vm.expectRevert(abi.encodeWithSelector(MirrorExpress.TooLate.selector, uint256(1 + 3 hours)));
        ex.draw(b);
        // the daily limit: $5k capacity
        _reprice();
        uint256 c = _wait(bob, 6_000e6); // $5,910 drawn > the $5k daily capacity
        vm.prank(op);
        vm.expectRevert();
        ex.draw(c);
        vm.prank(op);
        vm.expectRevert(MirrorExpress.Done.selector);
        ex.draw(a); // never twice
    }

    function test_repay_puts_it_back_in_escrow_and_cancel_refunds_from_there() public {
        uint256 id = _wait(alice, 1_000e6);
        vm.prank(op);
        ex.draw(id);
        vm.prank(op);
        ex.repay(id);
        assertEq(ex.drawnOut(), 0);
        vm.warp(block.timestamp + 3 hours);
        uint256 before = usdc.balanceOf(alice);
        vm.prank(alice);
        ex.cancel(id);
        assertEq(usdc.balanceOf(alice) - before, 1_000e6);
        assertEq(ex.insurance(), 0);
    }

    function test_owner_cant_take_escrow_or_needed_insurance_only_its_excess() public {
        vm.prank(bob);
        ex.fundInsurance(1_000e6);
        uint256 id = _wait(alice, 1_000e6);
        vm.prank(op);
        ex.draw(id);
        assertEq(ex.freeUsdc(), 0);
        vm.startPrank(owner);
        vm.expectRevert(abi.encodeWithSelector(MirrorExpress.NotFree.selector, 0));
        ex.withdraw(address(usdc), owner, 1);
        vm.expectRevert(abi.encodeWithSelector(MirrorExpress.NotFree.selector, 15e6));
        ex.releaseInsurance(owner, 16e6);
        ex.releaseInsurance(owner, 15e6);
        vm.stopPrank();
        assertEq(ex.insurance(), 985e6);
    }

    function test_fills_off_by_default_and_guardian_can_only_turn_off_or_lower() public {
        vm.prank(owner);
        ex.tightenFill(false, 5_000e6); // raising: ignored
        assertEq(ex.maxUncovered(), 2_000e6);
        vm.prank(owner);
        ex.tightenFill(true, 0);
        assertEq(ex.fillFeeBps(), 0);
        assertEq(ex.maxUncovered(), 0);
        vm.prank(alice);
        vm.expectRevert(MirrorExpress.NotInstant.selector);
        ex.buy(address(uni), 1_000e6, 0, true);
        vm.prank(owner);
        vm.expectRevert(MirrorExpress.BadParams.selector);
        ex.setFill(501, 5_000, 5_000, 0);
        vm.prank(bob);
        vm.expectRevert(MirrorExpress.OnlyGuardian.selector);
        ex.tightenFill(true, 0);
    }

    function test_small_waiting_buys_refused_and_instant_buys_cant_take_owed_stock() public {
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(MirrorExpress.TooSmall.selector, 10e6));
        ex.buy(address(uni), 9e6, 0, true);
        uint256 id = _wait(alice, 1_000e6);
        vm.prank(op);
        ex.draw(id);
        // the mint lands without settling: bob's instant buy can't take alice's stock
        _fill(4.85e18, type(uint256).max);
        assertEq(ex.freeTokens(address(uni)), 0);
        vm.prank(bob);
        vm.expectRevert(MirrorExpress.NotInstant.selector);
        ex.buy(address(uni), 100e6, 0, false);
        ex.settle(id);
        assertEq(uni.balanceOf(alice), 4.85e18);
    }

    function _deposit(uint256 amount) internal returns (uint64 depId, uint64 deadline, bytes memory sig) {
        depId = uint64(rhRouter.count());
        vm.startPrank(op);
        aapl.approve(address(vault), amount);
        vault.deposit{value: 0.002 ether}(address(aapl), amount, address(ex));
        vm.stopPrank();
        deadline = uint64(block.timestamp + 10 minutes);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerKey, hub.fastDigest(address(uni), address(ex), amount, depId, deadline));
        sig = abi.encodePacked(r, s, v);
    }

    /// Review F1: an older, cheaper undrawn buy can't take the stock bought with a drawn order's USDC,
    /// and the bot's voucher can't be replayed by anyone else.
    function test_stock_bought_for_a_drawn_order_is_reserved_for_it() public {
        uint256 b = _wait(bob, 1_000e6); // 4.85 shares at $200, never drawn
        vm.warp(block.timestamp + 30 minutes);
        _repriceTo(230e8);
        uint256 a = _wait(alice, 1_200e6);
        vm.prank(op);
        ex.draw(a);
        uint256 shares = _owed(a);
        (uint64 depId, uint64 deadline, bytes memory sig) = _deposit(shares);
        vm.prank(bob);
        vm.expectRevert(MirrorExpress.OnlyOperator.selector);
        ex.fastMint(address(uni), shares, depId, deadline, sig, b);
        vm.prank(op);
        ex.fastMint(address(uni), shares, depId, deadline, sig, type(uint256).max); // minted, not yet settled
        vm.expectRevert(MirrorExpress.NotFillable.selector);
        ex.settle(b);
        ex.settle(a);
        assertEq(uni.balanceOf(alice), shares);
        assertEq(ex.drawnOwed(address(uni)), 0);
    }

    /// Review F2: a timeout change can't make a drawn order cancellable early, and stock that lands
    /// after a refund is insurance's: never free for the owner, only redeemed home by the operator.
    function test_deadline_is_fixed_and_late_stock_belongs_to_insurance() public {
        vm.prank(bob);
        ex.fundInsurance(1_000e6);
        uint256 id = _wait(alice, 1_000e6);
        vm.prank(op);
        ex.draw(id);
        (uint64 depId,,) = _deposit(4.85e18);
        vm.prank(owner);
        ex.setConfig(op, op, fees, 40, 1, 10_000e6); // timeout 3h -> 1s
        vm.warp(block.timestamp + 1);
        vm.prank(alice);
        vm.expectRevert();
        ex.cancel(id);
        vm.warp(block.timestamp + 3 hours);
        _reprice();
        vm.prank(alice);
        ex.cancel(id); // refunded in full, $985 from insurance
        uint64 deadline = uint64(vm.getBlockTimestamp() + 10 minutes); // the stock lands late (via-ir caches block.timestamp)
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerKey, hub.fastDigest(address(uni), address(ex), 4.85e18, depId, deadline));
        vm.prank(op);
        ex.fastMint(address(uni), 4.85e18, depId, deadline, abi.encodePacked(r, s, v), type(uint256).max);
        assertEq(ex.freeTokens(address(uni)), 0);
        assertEq(ex.lateOwed(address(uni)), 4.85e18);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(MirrorExpress.NotFree.selector, 0));
        ex.withdraw(address(uni), owner, 1);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(MirrorExpress.NotFree.selector, 15e6));
        ex.releaseInsurance(owner, 16e6);
        // once CCIP confirms it, the operator sends it home to sell for insurance
        arcRouter.deliver(address(hub), BASE, address(relay), _carried());
        uint256 fee = hub.quoteRedeemTo(address(uni), 4.85e18, op);
        vm.prank(op);
        ex.redeem{value: fee}(address(uni), 4.85e18);
        assertEq(ex.lateOwed(address(uni)), 0);
    }

    function test_turning_fills_off_stops_draws_of_waiting_orders() public {
        uint256 id = _wait(alice, 1_000e6);
        vm.prank(owner);
        ex.tightenFill(true, 0);
        vm.prank(op);
        vm.expectRevert(MirrorExpress.IsHalted.selector);
        ex.draw(id);
    }

    function _repriceTo(uint128 p) internal {
        vm.prank(owner);
        oracle.confirmPrice(address(uni), p, uint64(block.timestamp));
    }
}
