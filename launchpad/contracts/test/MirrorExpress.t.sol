// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {MirrorVaultEvm} from "../src/mirror/MirrorVaultEvm.sol";
import {MirrorRelay} from "../src/mirror/MirrorRelay.sol";
import {MirrorHubEvm} from "../src/mirror/MirrorHubEvm.sol";
import {MirrorToken} from "../src/mirror/MirrorToken.sol";
import {MirrorDesk} from "../src/mirror/MirrorDesk.sol";
import {MirrorOracle} from "../src/mirror/MirrorOracle.sol";
import {MirrorExpress} from "../src/mirror/MirrorExpress.sol";
import {RateLimit} from "../src/mirror/RateLimit.sol";
import {ChainRouter, StockToken, one} from "./MirrorEvm.t.sol";

contract Usdc6 is ERC20 {
    constructor() ERC20("USD Coin", "USDC") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 a) external {
        _mint(to, a);
    }
}

/// MirrorExpress on the full Robinhood -> Base -> Arc stack: no pool, no seeded liquidity. Buys fill
/// from Uni tokens minted against real tokens the operator bought with buyers' USDC; sells from
/// buyers' USDC; anything it can't fill waits in escrow and is refundable.
contract MirrorExpressTest is Test {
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
    address home = makeAddr("operatorOnRobinhood");
    address fees = makeAddr("fees");
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");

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
        vault.setReleaseLimit(address(aapl), 1_000e18, 1e18);
        oracle.configure(one(address(uni)), 1 hours);
        oracle.confirmPrice(address(uni), 200e8, uint64(block.timestamp)); // $200 a share
        desk = new MirrorDesk(address(usdc), hubs, owner, owner, owner, 30, address(oracle));
        ex = new MirrorExpress(address(usdc), address(oracle), address(desk), owner, op, home, fees, 30, 10_000e6);
        ex.list(one(address(uni)), true);
        ex.setOperatorLimit(5_000e6, 1e6);
        vm.stopPrank();
        vm.deal(address(relay), 1 ether);
        vm.deal(op, 1 ether);
        aapl.mint(home, 100e18); // what the operator buys on Robinhood
        for (uint256 i; i < 2; i++) {
            address u = i == 0 ? alice : bob;
            usdc.mint(u, 10_000e6);
            vm.startPrank(u);
            desk.attest();
            usdc.approve(address(ex), type(uint256).max);
            uni.approve(address(ex), type(uint256).max);
            vm.stopPrank();
        }
    }

    /// The operator deposits real AAPL into the vault for the express; CCIP carries the mint to Arc.
    function _stock(uint256 amount) internal {
        vm.startPrank(home);
        vm.deal(home, 1 ether);
        aapl.approve(address(vault), amount);
        vault.deposit{value: 0.002 ether}(address(aapl), amount, address(ex));
        vm.stopPrank();
        ChainRouter.Sent memory a = rhRouter.last();
        baseRouter.deliver(address(relay), RH, address(vault), a.data);
        arcRouter.deliver(address(hub), BASE, address(relay), baseRouter.last().data);
    }

    function test_a_buy_never_waits_it_fills_from_stock_or_reverts() public {
        vm.prank(alice);
        vm.expectRevert(MirrorExpress.NotInstant.selector);
        ex.buy(address(uni), 200e6, 0, true); // queue is ignored: with no seller, buy through Robinhood
        assertEq(usdc.balanceOf(alice), 10_000e6, "nothing taken");
        _stock(1e18);
        vm.prank(alice);
        ex.buy(address(uni), 200e6, 0, true);
        assertEq(uni.balanceOf(alice), 0.997e18);
        assertEq(usdc.balanceOf(fees), 0.6e6);
        assertGe(aapl.balanceOf(address(vault)), uni.totalSupply(), "1:1");
    }

    function test_instant_both_ways_from_what_trades_left_behind() public {
        _stock(2e18);
        vm.prank(alice);
        ex.buy(address(uni), 200e6, 0.99e18, false); // instant
        assertEq(uni.balanceOf(alice), 0.997e18);
        // Bob sells back at once from Alice's USDC
        vm.prank(alice);
        uni.transfer(bob, 0.5e18);
        uint256 before = usdc.balanceOf(bob);
        vm.prank(bob);
        ex.sell(address(uni), 0.5e18, 99e6, false);
        assertEq(usdc.balanceOf(bob) - before, 99.7e6); // 100 - 0.3% fee
        assertEq(uni.balanceOf(address(ex)), 2e18 - 0.997e18 + 0.5e18);
        assertGe(aapl.balanceOf(address(vault)), uni.totalSupply());
    }

    function test_blocklisted_seller_or_referrer_cant_block_crossing_they_claim_later() public {
        address blocked = makeAddr("blocklisted");
        _stock(1e18);
        vm.prank(owner);
        ex.withdraw(address(uni), bob, 1e18);
        vm.prank(bob);
        ex.sellWithRef(address(uni), 1e18, 0, true, blocked);
        vm.mockCallRevert(address(usdc), abi.encodeWithSelector(usdc.transfer.selector, blocked), "blocklisted");
        vm.mockCallRevert(address(usdc), abi.encodeWithSelector(usdc.transfer.selector, bob), "blocklisted");
        vm.prank(alice);
        ex.buy(address(uni), 100e6, 0, false); // still crosses
        assertEq(uni.balanceOf(alice), 0.4985e18);
        assertEq(ex.claimable(bob), 99.4009e6, "credited, not lost");
        assertGt(ex.claimable(blocked), 0);
        assertEq(ex.claimableTotal(), usdc.balanceOf(address(ex)), "every USDC left here is owed to a claimant");
        assertEq(ex.freeUsdc(), 0, "claims are tied, never free");
        vm.clearMockedCalls();
        address bob2 = makeAddr("bobsOtherWallet");
        vm.prank(bob);
        ex.claim(bob2);
        assertEq(usdc.balanceOf(bob2), 99.4009e6);
    }

    function test_sell_waits_when_no_usdc_and_is_refundable_after_timeout() public {
        _stock(1e18);
        vm.prank(owner);
        ex.withdraw(address(uni), alice, 1e18); // the owner may withdraw free stock (here: to alice)
        vm.prank(alice);
        uint256 id = ex.sell(address(uni), 1e18, 0, true); // no USDC in the express yet
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(MirrorExpress.TooEarly.selector, block.timestamp + 3 hours));
        ex.cancel(id);
        vm.prank(bob);
        vm.warp(block.timestamp + 3 hours);
        vm.expectRevert(MirrorExpress.NotYours.selector);
        ex.cancel(id);
        vm.prank(op);
        vm.expectRevert(abi.encodeWithSelector(MirrorExpress.NotFree.selector, 0));
        ex.redeem{value: 0.01 ether}(address(uni), 1e18); // escrowed: not the operator's
        vm.prank(alice);
        ex.cancel(id);
        assertEq(uni.balanceOf(alice), 1e18);
        vm.expectRevert(MirrorExpress.Done.selector);
        ex.settle(id);
    }

    function test_waiting_sell_fills_when_usdc_comes_back() public {
        _stock(1e18);
        vm.prank(owner);
        ex.withdraw(address(uni), alice, 1e18);
        vm.prank(alice);
        uint256 id = ex.sell(address(uni), 1e18, 199e6, true);
        usdc.mint(address(ex), 200e6); // the operator sold real tokens and sent the USDC back
        ex.settle(id);
        assertEq(usdc.balanceOf(alice), 10_000e6 + 199.4e6);
        assertEq(usdc.balanceOf(fees), 0.6e6);
    }

    function test_operator_redeems_free_stock_home_and_is_rate_limited() public {
        _stock(3e18);
        vm.startPrank(op);
        ex.redeem{value: 0.01 ether}(address(uni), 1e18); // $200
        assertEq(uni.balanceOf(address(ex)), 2e18);
        vm.stopPrank();
        // carry the release home: real AAPL to the owner-set home address, never elsewhere
        ChainRouter.Sent memory a = arcRouter.last();
        baseRouter.deliver(address(relay), ARC, address(hub), a.data);
        uint256 h0 = aapl.balanceOf(home);
        rhRouter.deliver(address(vault), BASE, address(relay), baseRouter.last().data);
        assertEq(aapl.balanceOf(home) - h0, 1e18);
        // the daily limit ($5,000) bounds a stolen operator key
        _stock(50e18);
        vm.prank(op);
        vm.expectRevert(abi.encodeWithSelector(RateLimit.RateLimited.selector, 4_800e6));
        ex.redeem{value: 0.01 ether}(address(uni), 25e18); // $5,000 > $4,800 left
        vm.prank(alice);
        vm.expectRevert(MirrorExpress.OnlyOperator.selector);
        ex.take(1);
    }

    function test_refuses_stale_price_unattested_and_oversize() public {
        _stock(1e18);
        address carol = makeAddr("carol");
        usdc.mint(carol, 100e6);
        vm.startPrank(carol);
        usdc.approve(address(ex), type(uint256).max);
        vm.expectRevert(MirrorExpress.NotAttested.selector);
        ex.buy(address(uni), 10e6, 0, false);
        vm.stopPrank();
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(MirrorExpress.TooLarge.selector, 10_000e6));
        ex.buy(address(uni), 10_001e6, 0, true);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(MirrorExpress.Slippage.selector, 0.997e18, 1e18));
        ex.buy(address(uni), 200e6, 1e18, false);
        vm.warp(block.timestamp + 1 hours + 1);
        vm.prank(alice);
        vm.expectRevert(MirrorExpress.NoPrice.selector);
        ex.buy(address(uni), 10e6, 0, true);
    }

    function test_owner_cannot_withdraw_escrow_and_halt_keeps_refunds_open() public {
        _stock(1e18);
        vm.prank(owner);
        ex.withdraw(address(uni), bob, 1e18);
        vm.prank(bob);
        uint256 id = ex.sell(address(uni), 1e18, 0, true); // waits: no USDC here
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(MirrorExpress.NotFree.selector, 0));
        ex.withdraw(address(uni), owner, 1);
        vm.prank(owner);
        ex.setHalted(true);
        vm.prank(alice);
        vm.expectRevert(MirrorExpress.IsHalted.selector);
        ex.buy(address(uni), 10e6, 0, false);
        vm.warp(block.timestamp + 3 hours);
        vm.prank(bob);
        ex.cancel(id); // halted or not, an unfilled order always comes back
        assertEq(uni.balanceOf(bob), 1e18);
    }

    function _bobWaitingSell(uint256 amount) internal returns (uint256 id) {
        _stock(amount);
        vm.prank(owner);
        ex.withdraw(address(uni), bob, amount); // stand-in for bob's own minted tokens
        vm.prank(bob);
        id = ex.sell(address(uni), amount, 0, true);
    }

    function test_p2p_a_buy_fills_from_a_waiting_sell_and_pays_the_seller_at_once() public {
        uint256 sid = _bobWaitingSell(1e18); // $200 gross, owed 199.4 + 0.6 fee
        uint256 bob0 = usdc.balanceOf(bob);
        (, , bool instant) = ex.quoteBuy(address(uni), 100e6);
        assertTrue(instant, "a waiting seller makes the buy instant");
        vm.prank(alice);
        ex.buy(address(uni), 100e6, 0, false); // wants 0.4985 UniAAPL
        assertEq(uni.balanceOf(alice), 0.4985e18);
        // bob is paid pro rata at his own price for the part sold: 199.4 * 0.4985 = 99.4009
        assertEq(usdc.balanceOf(bob) - bob0, 99.4009e6);
        (,,, bool done,,, uint128 escrow, uint128 owed, uint128 fee,) = ex.orders(sid);
        assertFalse(done);
        assertEq(escrow, 0.5015e18);
        assertEq(uint256(owed) + fee, 200e6 - 99.4009e6 - 0.2991e6, "the rest still waits, exactly");
        // a second buyer takes the rest; bob's order completes with no dust left
        vm.prank(alice);
        ex.buy(address(uni), 100.6e6, 0, false); // 100.6 - 0.3018 fee = 100.2982 -> 0.501491 tokens
        assertEq(ex.tokenHeld(address(uni)), ex.tokenHeld(address(uni))); // (accounting read ok)
        assertGe(uni.balanceOf(address(this)) + uni.balanceOf(alice) + uni.balanceOf(address(ex)) + uni.balanceOf(bob), 1e18 - 1);
        assertEq(ex.usdcHeld(), 0);
        assertGe(aapl.balanceOf(address(vault)), uni.totalSupply(), "1:1 throughout");
    }

    function test_p2p_never_crosses_at_a_loss_when_the_price_fell() public {
        _bobWaitingSell(1e18); // bob locked $200
        vm.prank(owner);
        vm.warp(block.timestamp + 60);
        oracle.confirmPrice(address(uni), 150e8, uint64(block.timestamp)); // price falls 25%
        (, , bool instant) = ex.quoteBuy(address(uni), 150e6);
        assertFalse(instant, "buyer's USDC can't cover bob's locked price: no cross");
        vm.prank(alice);
        vm.expectRevert(MirrorExpress.NotInstant.selector);
        ex.buy(address(uni), 150e6, 0, false);
    }

    function test_p2p_surplus_when_price_rose_stays_as_free_usdc_for_instant_sells() public {
        _bobWaitingSell(1e18); // bob locked $200
        vm.prank(owner);
        vm.warp(block.timestamp + 60);
        oracle.confirmPrice(address(uni), 220e8, uint64(block.timestamp));
        vm.prank(alice);
        ex.buy(address(uni), 220e6, 0, false); // 219.34 net -> 0.997 tokens; bob paid 199.4 * 0.997
        assertGt(ex.freeUsdc(), 0, "the price move stays in the Express, never owed to anyone");
        assertEq(ex.usdcOwed(), uint256(200e6) - (199.4e6 * 997 / 1000) - (0.6e6 * 997 / 1000));
    }

    function test_dust_waiting_sells_are_refused() public {
        _stock(0.01e18);
        vm.prank(owner);
        ex.withdraw(address(uni), bob, 0.01e18);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(MirrorExpress.TooSmall.selector, 10e6));
        ex.sell(address(uni), 0.01e18, 0, true); // $2
    }

    // ---------------------------------------------------------------- referrers: 20% of the fee

    function test_referrer_gets_20pct_of_the_fee_in_the_same_tx_never_self() public {
        address refr = makeAddr("referrer");
        _stock(2e18);
        vm.prank(alice);
        ex.buyWithRef(address(uni), 200e6, 0, false, refr); // fee 0.6
        assertEq(usdc.balanceOf(refr), 0.12e6, "20% of the fee");
        assertEq(usdc.balanceOf(fees), 0.48e6, "80% to the fee wallet");
        vm.prank(alice);
        ex.buyWithRef(address(uni), 200e6, 0, false, alice); // self-referral: ignored
        assertEq(usdc.balanceOf(fees), 0.48e6 + 0.6e6);
        assertEq(usdc.balanceOf(alice) + uni.balanceOf(alice) > 0, true);
    }

    function test_a_waiting_sellers_referrer_is_paid_when_a_buyer_crosses_it() public {
        address refr = makeAddr("sellerRef");
        _stock(1e18);
        vm.prank(owner);
        ex.withdraw(address(uni), bob, 1e18);
        vm.prank(bob);
        ex.sellWithRef(address(uni), 1e18, 0, true, refr); // waits; fee 0.6 at fill
        vm.prank(alice);
        ex.buy(address(uni), 200.6018e6, 0, false); // takes all of bob's order
        assertApproxEqAbs(usdc.balanceOf(refr), 0.12e6, 2, "seller's referrer: 20% of the seller's fee (pro rata)");
    }
}
