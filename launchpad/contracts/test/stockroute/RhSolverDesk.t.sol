// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {StockRouteBase} from "./StockRouteBase.sol";
import {MockToken, MockHypMailbox, MockKyberRouter} from "./StockRouteMocks.sol";
import {RhSolverDesk} from "../../src/stockroute/RhSolverDesk.sol";
import {KyberCheck} from "../../src/stockroute/lib/KyberCheck.sol";
import {Venue, VENUE_KYBER} from "../../src/stockroute/lib/Types.sol";

/// A Kyber router stand-in that tries to re-enter the desk in the middle of the swap, checks that the desk refused
/// with its reentrancy error and nothing else, and then swaps honestly (so the outer call completes and the test can
/// read what happened).
contract ReentrantKyber {
    uint256 public rate;
    uint256 public payBps;
    address public payTo;
    uint256 public extraPull;

    // appended storage (the layout above mirrors MockKyberRouter so `vm.etch` keeps its settings)
    uint8 public mode; // 1 sweep(token), 2 buyAndLock, 3 sell, 4 repair
    address public token;
    uint256 public refused;

    function arm(uint8 m, address t) external {
        (mode, token) = (m, t);
    }

    function swap(KyberCheck.SwapExecutionParams calldata p) external payable returns (uint256 out, uint256 gas) {
        RhSolverDesk desk = RhSolverDesk(payable(msg.sender));
        bytes memory data;
        if (mode == 1) data = abi.encodeCall(RhSolverDesk.sweep, (token));
        else if (mode == 2) data = abi.encodeCall(RhSolverDesk.buyAndLock, (bytes32(uint256(1)), token, 1, 0, "", bytes32(uint256(1))));
        else if (mode == 3) data = abi.encodeCall(RhSolverDesk.sell, (bytes32(uint256(1)), token, 1, 0, ""));
        else data = abi.encodeCall(RhSolverDesk.repair, (token, 1, 0, ""));
        (bool ok, bytes memory why) = address(desk).call(data);
        require(!ok, "re-entered");
        require(why.length == 4 && bytes4(why) == ReentrancyGuard.ReentrancyGuardReentrantCall.selector, "other error");
        refused++;
        KyberCheck.SwapDescriptionV2 calldata d = p.desc;
        IERC20(d.srcToken).transferFrom(msg.sender, address(this), d.amount);
        out = d.amount * rate / 1e18;
        MockToken(d.dstToken).mint(d.dstReceiver, out);
        gas = 0;
    }
}

/// A caller that cannot receive ETH (the unspent Hyperlane fee cannot be refunded to it).
contract NoEthSolver {
    function go(RhSolverDesk desk, IERC20 usdg, bytes calldata data) external payable {
        usdg.approve(address(desk), type(uint256).max);
        (bool ok, bytes memory why) = address(desk).call{value: msg.value}(data);
        if (!ok) {
            assembly {
                revert(add(why, 32), mload(why))
            }
        }
    }
}

/// STARKPad stocks fast lane (design S §4): the solver's Robinhood helper against route B's real collateral router
/// bytecode on the mailbox stand-in.
contract RhSolverDeskTest is StockRouteBase {
    RhSolverDesk desk;
    address solver = makeAddr("solver");
    address solver2 = makeAddr("solver2");
    address treasury = makeAddr("treasury");
    bytes32 constant SN_SOLVER = bytes32(uint256(0x0501e7));
    uint256 constant MASK = (1 << 40) - 1;
    /// an order id with a non-trivial 40-bit tag
    bytes32 constant ORDER = bytes32(uint256(0x03a1b2c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f5061728394a5b6c7d8e9));

    event Bought(bytes32 indexed orderId, address indexed solver, address indexed stock, uint256 usdgIn, uint256 got, uint256 locked, bytes32 messageId, bytes32 snRecipient);
    event Sold(bytes32 indexed orderId, address indexed solver, address indexed stock, uint256 amount, uint256 got);
    event Donated(address indexed solver, address indexed stock, uint256 usdgIn, uint256 donated, address router);

    function setUp() public override {
        super.setUp();
        desk = new RhSolverDesk(address(route), KYBER_ID, treasury);
        for (uint256 i; i < 2; ++i) {
            address s = i == 0 ? solver : solver2;
            usdg.mint(s, 1_000_000e6);
            vm.deal(s, 10 ether);
            vm.startPrank(s);
            usdg.approve(address(desk), type(uint256).max);
            nvda.approve(address(desk), type(uint256).max);
            vm.stopPrank();
        }
    }

    function _buyRoute(uint256 usdgIn) internal view returns (bytes memory) {
        return _kyberRoute(address(usdg), address(nvda), usdgIn, address(desk));
    }

    function _sellRoute(uint256 amount) internal view returns (bytes memory) {
        return _kyberRoute(address(nvda), address(usdg), amount, address(desk));
    }

    function _buy(bytes32 orderId, uint256 usdgIn, uint256 minStock) internal returns (bytes32 id, uint256 locked) {
        vm.prank(solver);
        (id, locked) = desk.buyAndLock{value: FEE}(orderId, address(nvda), usdgIn, minStock, _buyRoute(usdgIn), SN_SOLVER);
    }

    function _neutral() internal view {
        assertEq(nvda.balanceOf(address(desk)), 0, "desk holds no stock");
        assertEq(usdg.balanceOf(address(desk)), 0, "desk holds no USDG");
        assertEq(address(desk).balance, 0, "desk holds no ETH");
        assertEq(usdg.allowance(address(desk), address(kyber)), 0, "no USDG approval left");
        assertEq(nvda.allowance(address(desk), address(kyber)), 0, "no stock approval left to the venue");
        assertEq(nvda.allowance(address(desk), nvdaRouter), 0, "no stock approval left to the router");
    }

    // ───────────────────────────── constructor ─────────────────────────────

    function test_constructor_pins_the_route_and_its_kyber_venue() public {
        assertEq(address(desk.ROUTE()), address(route));
        assertEq(desk.USDG(), address(usdg));
        assertEq(desk.MAILBOX(), address(mailbox));
        assertEq(desk.SWEEP_TO(), treasury);
        assertEq(desk.VENUE_ID(), KYBER_ID);
        assertEq(desk.TAG_MASK(), MASK);
        vm.expectRevert(RhSolverDesk.BadConfig.selector);
        new RhSolverDesk(address(0xdead), KYBER_ID, treasury);
        vm.expectRevert(RhSolverDesk.BadConfig.selector);
        new RhSolverDesk(address(route), KYBER_ID, address(0));
        vm.expectRevert(RhSolverDesk.BadVenue.selector);
        new RhSolverDesk(address(route), GENERIC_ID, treasury); // a balance-delta-only venue is not accepted
        vm.expectRevert(RhSolverDesk.BadVenue.selector);
        new RhSolverDesk(address(route), 9, treasury); // never added
    }

    // ───────────────────────────── buyAndLock ─────────────────────────────

    function test_buyAndLock_buys_tags_locks_and_returns_the_dust() public {
        uint256 usdgIn = 150e6;
        uint256 got = usdgIn * 1e10; // $100 a share
        uint256 tag = uint256(ORDER) & MASK;
        uint256 expectLocked = got - ((got - tag) & MASK);
        uint256 u0 = usdg.balanceOf(solver);
        uint256 e0 = solver.balance;
        uint256 c0 = nvda.balanceOf(nvdaRouter);
        uint256 n0 = mailbox.sentCount();

        vm.expectEmit(true, true, true, false, address(desk));
        emit Bought(ORDER, solver, address(nvda), usdgIn, got, expectLocked, bytes32(0), SN_SOLVER);
        vm.prank(solver);
        (bytes32 id, uint256 locked) =
            desk.buyAndLock{value: 5 * FEE}(ORDER, address(nvda), usdgIn, expectLocked, _buyRoute(usdgIn), SN_SOLVER);

        assertEq(locked, expectLocked);
        assertEq(locked & MASK, tag, "the locked amount carries the order's 40-bit tag");
        assertLe(locked, got);
        assertLt(got - locked, 1 << 40, "dust is below 2^40 raw units");
        assertEq(nvda.balanceOf(nvdaRouter) - c0, locked, "exactly the tagged amount is locked in route B's router");
        assertEq(nvda.balanceOf(solver), got - locked, "the dust went back to the solver");
        assertEq(u0 - usdg.balanceOf(solver), usdgIn);
        assertEq(e0 - solver.balance, FEE, "only the Hyperlane fee was kept; the overpayment came back");
        assertEq(mailbox.sentCount(), n0 + 1);
        (address from, bytes32 to, uint256 amount) = _lastWarp();
        assertEq(from, nvdaRouter);
        assertEq(to, SN_SOLVER, "minted to the solver's Starknet account");
        assertEq(amount, locked, "the message carries the tagged amount");
        assertEq(mailbox.lastSent().id, id, "the returned id is the dispatched message's");
        assertTrue(desk.doneFor(solver, ORDER));
        assertEq(desk.lockable(ORDER, got), locked);
        assertEq(desk.tagOf(ORDER), tag);
        _neutral();
    }

    /// Spec §2.1 as built: locking stock gives NO release room back (the net-flow credit was rejected for route B).
    function test_a_lock_gives_no_release_room_back() public {
        vm.prank(owner);
        guard.setSaleShare(nvdaRouter, 8_000);
        nvda.mint(nvdaRouter, 100e18);
        _release(SN_NVDA, nvdaRouter, stranger, 20e18); // the public part (20e18) is now empty
        assertEq(guard.available(nvdaRouter), 0);
        uint256 sale0 = guard.availableSale(nvdaRouter);
        _buy(ORDER, 500e6, 0); // 5 NVDA locked
        assertEq(guard.available(nvdaRouter), 0, "a lock does not refill the public part");
        assertEq(guard.availableSale(nvdaRouter), sale0, "nor the sale reserve");
    }

    function test_buyAndLock_double_buy_guard_is_per_caller_and_order() public {
        _buy(ORDER, 50e6, 0);
        vm.prank(solver);
        vm.expectRevert(RhSolverDesk.AlreadyBought.selector);
        desk.buyAndLock{value: FEE}(ORDER, address(nvda), 50e6, 0, _buyRoute(50e6), SN_SOLVER);
        // another order, or another caller for the same order id, is not blocked (the guard is only a convenience)
        _buy(bytes32(uint256(ORDER) + 1), 50e6, 0);
        vm.prank(solver2);
        desk.buyAndLock{value: FEE}(ORDER, address(nvda), 50e6, 0, _buyRoute(50e6), SN_SOLVER);
        assertTrue(desk.doneFor(solver2, ORDER));
    }

    function test_buyAndLock_a_failed_buy_does_not_burn_the_guard() public {
        kyber.setPayBps(9_000);
        vm.prank(solver);
        vm.expectRevert();
        desk.buyAndLock{value: FEE}(ORDER, address(nvda), 50e6, 50e16, _buyRoute(50e6), SN_SOLVER);
        assertFalse(desk.doneFor(solver, ORDER));
        kyber.setPayBps(10_000);
        _buy(ORDER, 50e6, 0);
    }

    function test_buyAndLock_floor_is_on_the_locked_amount() public {
        uint256 usdgIn = 50e6;
        uint256 got = usdgIn * 1e10;
        uint256 locked = desk.lockable(ORDER, got);
        vm.prank(solver);
        vm.expectRevert(abi.encodeWithSelector(RhSolverDesk.Slippage.selector, locked, locked + 1));
        desk.buyAndLock{value: FEE}(ORDER, address(nvda), usdgIn, locked + 1, _buyRoute(usdgIn), SN_SOLVER);
        // a floor the swap output meets but the rounded amount does not is refused too
        if (got > locked) {
            vm.prank(solver);
            vm.expectRevert(abi.encodeWithSelector(RhSolverDesk.Slippage.selector, locked, got));
            desk.buyAndLock{value: FEE}(ORDER, address(nvda), usdgIn, got, _buyRoute(usdgIn), SN_SOLVER);
        }
        (, uint256 l) = _buy(ORDER, usdgIn, locked);
        assertEq(l, locked);
    }

    function test_buyAndLock_output_below_the_tag_is_refused() public {
        kyber.setRate(1e18); // 1 raw stock unit per USDG unit: 5 units out, far below any real tag
        uint256 tag = uint256(ORDER) & MASK;
        vm.prank(solver);
        vm.expectRevert(abi.encodeWithSelector(RhSolverDesk.BelowTag.selector, 5, tag));
        desk.buyAndLock{value: FEE}(ORDER, address(nvda), 5, 0, _buyRoute(5), SN_SOLVER);
        // tag 0 and an output below 2^40 would lock nothing
        bytes32 zeroTag = bytes32(uint256(1) << 40);
        vm.prank(solver);
        vm.expectRevert(RhSolverDesk.ZeroAmount.selector);
        desk.buyAndLock{value: FEE}(zeroTag, address(nvda), 5, 0, _buyRoute(5), SN_SOLVER);
    }

    function test_buyAndLock_refuses_bad_inputs() public {
        bytes memory r = _buyRoute(50e6);
        vm.startPrank(solver);
        vm.expectRevert(RhSolverDesk.BadRecipient.selector);
        desk.buyAndLock{value: FEE}(ORDER, address(nvda), 50e6, 0, r, bytes32(0));
        vm.expectRevert(RhSolverDesk.BadRecipient.selector);
        desk.buyAndLock{value: FEE}(ORDER, address(nvda), 50e6, 0, r, bytes32(uint256(1) << 251));
        vm.expectRevert(RhSolverDesk.NoRoute.selector);
        desk.buyAndLock{value: FEE}(ORDER, address(tsla), 50e6, 0, _kyberRoute(address(usdg), address(tsla), 50e6, address(desk)), SN_SOLVER);
        vm.expectRevert(RhSolverDesk.BadToken.selector);
        desk.buyAndLock{value: FEE}(ORDER, address(usdg), 50e6, 0, r, SN_SOLVER);
        vm.expectRevert(RhSolverDesk.ZeroAmount.selector);
        desk.buyAndLock{value: FEE}(ORDER, address(nvda), 0, 0, _buyRoute(0), SN_SOLVER);
        // without the Hyperlane fee the lock (and so the whole call) reverts
        vm.expectRevert();
        desk.buyAndLock(ORDER, address(nvda), 50e6, 0, r, SN_SOLVER);
        vm.stopPrank();
        assertFalse(desk.doneFor(solver, ORDER));
        assertEq(usdg.balanceOf(solver), 1_000_000e6, "nothing was spent");
    }

    /// The calldata is validated exactly as RhStockRoute's boxes validate a Kyber venue's (KyberCheck codes 1 to 7).
    function test_buyAndLock_hostile_kyber_calldata_is_refused() public {
        uint256 a = 50e6;
        KyberCheck.SwapExecutionParams memory p;
        vm.startPrank(solver);

        vm.expectRevert(abi.encodeWithSelector(KyberCheck.KyberRoute.selector, uint8(1)));
        desk.buyAndLock{value: FEE}(ORDER, address(nvda), a, 0, abi.encodeWithSelector(bytes4(0xdeadbeef), _kyberParams(address(usdg), address(nvda), a, address(desk))), SN_SOLVER);

        p = _kyberParams(address(tsla), address(nvda), a, address(desk));
        vm.expectRevert(abi.encodeWithSelector(KyberCheck.KyberRoute.selector, uint8(2)));
        desk.buyAndLock{value: FEE}(ORDER, address(nvda), a, 0, abi.encodeWithSelector(KyberCheck.SWAP, p), SN_SOLVER);

        p = _kyberParams(address(usdg), address(tsla), a, address(desk));
        vm.expectRevert(abi.encodeWithSelector(KyberCheck.KyberRoute.selector, uint8(3)));
        desk.buyAndLock{value: FEE}(ORDER, address(nvda), a, 0, abi.encodeWithSelector(KyberCheck.SWAP, p), SN_SOLVER);

        p = _kyberParams(address(usdg), address(nvda), a, stranger); // output to someone else
        vm.expectRevert(abi.encodeWithSelector(KyberCheck.KyberRoute.selector, uint8(4)));
        desk.buyAndLock{value: FEE}(ORDER, address(nvda), a, 0, abi.encodeWithSelector(KyberCheck.SWAP, p), SN_SOLVER);

        p = _kyberParams(address(usdg), address(nvda), a + 1, address(desk)); // another amount
        vm.expectRevert(abi.encodeWithSelector(KyberCheck.KyberRoute.selector, uint8(5)));
        desk.buyAndLock{value: FEE}(ORDER, address(nvda), a, 0, abi.encodeWithSelector(KyberCheck.SWAP, p), SN_SOLVER);

        p = _kyberParams(address(usdg), address(nvda), a, address(desk));
        p.desc.feeReceivers = new address[](1);
        p.desc.feeReceivers[0] = stranger;
        p.desc.feeAmounts = new uint256[](1);
        p.desc.feeAmounts[0] = 100;
        vm.expectRevert(abi.encodeWithSelector(KyberCheck.KyberRoute.selector, uint8(6)));
        desk.buyAndLock{value: FEE}(ORDER, address(nvda), a, 0, abi.encodeWithSelector(KyberCheck.SWAP, p), SN_SOLVER);

        p = _kyberParams(address(usdg), address(nvda), a, address(desk));
        p.desc.permit = hex"01";
        vm.expectRevert(abi.encodeWithSelector(KyberCheck.KyberRoute.selector, uint8(7)));
        desk.buyAndLock{value: FEE}(ORDER, address(nvda), a, 0, abi.encodeWithSelector(KyberCheck.SWAP, p), SN_SOLVER);
        vm.stopPrank();
    }

    function test_buyAndLock_a_venue_that_pays_elsewhere_or_overspends_reverts() public {
        kyber.setPayTo(stranger); // pays the output to another address: the desk measures 0
        vm.prank(solver);
        vm.expectRevert();
        desk.buyAndLock{value: FEE}(ORDER, address(nvda), 50e6, 1, _buyRoute(50e6), SN_SOLVER);
        kyber.setPayTo(address(0));
        kyber.setExtraPull(1); // tries to pull one unit more than the exact approval
        vm.prank(solver);
        vm.expectRevert(RhSolverDesk.SwapFailed.selector);
        desk.buyAndLock{value: FEE}(ORDER, address(nvda), 50e6, 1, _buyRoute(50e6), SN_SOLVER);
    }

    /// The route's guardian disabling the Kyber venue stops the desk as well.
    function test_a_venue_disabled_in_the_route_is_refused_here() public {
        vm.prank(guardian);
        route.disableVenue(KYBER_ID);
        vm.prank(solver);
        vm.expectRevert(RhSolverDesk.VenueOff.selector);
        desk.buyAndLock{value: FEE}(ORDER, address(nvda), 50e6, 0, _buyRoute(50e6), SN_SOLVER);
    }

    /// H1: stray tokens and forced ETH cannot block a buy and are never paid out to the next caller.
    function test_buyAndLock_is_balance_neutral_with_stray_dust_in_the_desk() public {
        nvda.mint(address(desk), 1);
        usdg.mint(address(desk), 1);
        vm.deal(address(desk), 1);
        uint256 u0 = usdg.balanceOf(solver);
        uint256 e0 = solver.balance;
        uint256 got = 150e6 * 1e10;
        (, uint256 locked) = _buy(ORDER, 150e6, 0);
        assertEq(nvda.balanceOf(address(desk)), 1, "the stray stock unit is still there");
        assertEq(usdg.balanceOf(address(desk)), 1, "the stray USDG unit is still there");
        assertEq(address(desk).balance, 1, "the stray wei is still there");
        assertEq(nvda.balanceOf(solver), got - locked, "the caller got its own dust and nothing more");
        assertEq(u0 - usdg.balanceOf(solver), 150e6);
        assertEq(e0 - solver.balance, FEE);
        // anyone sweeps the strays to the treasury
        vm.startPrank(stranger);
        desk.sweep(address(nvda));
        desk.sweep(address(usdg));
        desk.sweep(address(0));
        vm.stopPrank();
        assertEq(nvda.balanceOf(treasury), 1);
        assertEq(usdg.balanceOf(treasury), 1);
        assertEq(treasury.balance, 1);
        _neutral();
    }

    function test_a_caller_that_rejects_eth_only_hurts_itself() public {
        NoEthSolver s = new NoEthSolver();
        usdg.mint(address(s), 100e6);
        bytes memory data = abi.encodeCall(RhSolverDesk.buyAndLock, (ORDER, address(nvda), 50e6, 0, _buyRoute(50e6), SN_SOLVER));
        vm.expectRevert(RhSolverDesk.EthSendFailed.selector);
        s.go{value: 2 * FEE}(desk, IERC20(address(usdg)), data);
        s.go{value: FEE}(desk, IERC20(address(usdg)), data); // the exact fee leaves nothing to refund
        _neutral();
    }

    function test_reentrancy_from_the_venue_is_refused_on_every_function() public {
        nvda.mint(address(desk), 7); // something a re-entrant sweep could take
        ReentrantKyber evil = new ReentrantKyber();
        vm.etch(address(kyber), address(evil).code);
        ReentrantKyber k = ReentrantKyber(address(kyber));
        for (uint8 mode = 1; mode <= 4; ++mode) {
            k.arm(mode, address(nvda));
            vm.prank(solver);
            desk.buyAndLock{value: FEE}(bytes32(uint256(ORDER) + mode), address(nvda), 50e6, 0, _buyRoute(50e6), SN_SOLVER);
            assertEq(k.refused(), mode, "the nested call hit the reentrancy guard");
        }
        assertEq(nvda.balanceOf(treasury), 0, "nothing was swept in the middle of a swap");
        assertEq(nvda.balanceOf(address(desk)), 7);
    }

    // ───────────────────────────── sell ─────────────────────────────

    function test_sell_pays_everything_to_the_caller_and_has_no_replay_guard() public {
        nvda.mint(solver, 3e18);
        kyber.setRate(1e8); // 1 NVDA = 100 USDG
        uint256 u0 = usdg.balanceOf(solver);
        vm.expectEmit(true, true, true, true, address(desk));
        emit Sold(ORDER, solver, address(nvda), 1e18, 100e6);
        vm.prank(solver);
        uint256 got = desk.sell(ORDER, address(nvda), 1e18, 100e6, _sellRoute(1e18));
        assertEq(got, 100e6);
        assertEq(usdg.balanceOf(solver) - u0, 100e6);
        vm.prank(solver);
        desk.sell(ORDER, address(nvda), 2e18, 200e6, _sellRoute(2e18)); // the same order id again (a split sale)
        assertEq(usdg.balanceOf(solver) - u0, 300e6);
        assertEq(nvda.balanceOf(solver), 0);
        _neutral();
    }

    function test_sell_floor_and_inputs() public {
        nvda.mint(solver, 1e18);
        kyber.setRate(1e8);
        vm.startPrank(solver);
        vm.expectRevert(abi.encodeWithSelector(RhSolverDesk.Slippage.selector, 100e6, 100e6 + 1));
        desk.sell(ORDER, address(nvda), 1e18, 100e6 + 1, _sellRoute(1e18));
        vm.expectRevert(RhSolverDesk.ZeroAmount.selector);
        desk.sell(ORDER, address(nvda), 0, 0, _sellRoute(0));
        vm.expectRevert(RhSolverDesk.NoRoute.selector);
        desk.sell(ORDER, address(tsla), 1e18, 0, _kyberRoute(address(tsla), address(usdg), 1e18, address(desk)));
        vm.expectRevert(RhSolverDesk.BadToken.selector);
        desk.sell(ORDER, address(usdg), 1e6, 0, _sellRoute(1e6));
        vm.expectRevert(abi.encodeWithSelector(KyberCheck.KyberRoute.selector, uint8(4)));
        desk.sell(ORDER, address(nvda), 1e18, 0, _kyberRoute(address(nvda), address(usdg), 1e18, solver));
        vm.stopPrank();
        assertEq(nvda.balanceOf(solver), 1e18);
    }

    // ───────────────────────────── repair ─────────────────────────────

    /// §5.7: a repair is a DONATION. Collateral rises; no message, no mint, no change in release room.
    function test_repair_donates_to_the_collateral_router_without_a_message() public {
        uint256 c0 = nvda.balanceOf(nvdaRouter);
        uint256 n0 = mailbox.sentCount();
        uint256 a0 = guard.available(nvdaRouter);
        uint256 u0 = usdg.balanceOf(solver);
        vm.expectEmit(true, true, false, true, address(desk));
        emit Donated(solver, address(nvda), 200e6, 2e18, nvdaRouter);
        vm.prank(solver);
        uint256 donated = desk.repair(address(nvda), 200e6, 2e18, _buyRoute(200e6));
        assertEq(donated, 2e18);
        assertEq(nvda.balanceOf(nvdaRouter) - c0, 2e18, "collateral up by the whole purchase (no tag rounding)");
        assertEq(mailbox.sentCount(), n0, "no Hyperlane message: nothing is minted on Starknet");
        assertEq(guard.available(nvdaRouter), a0, "release room unchanged");
        assertEq(u0 - usdg.balanceOf(solver), 200e6);
        assertEq(nvda.balanceOf(solver), 0);
        _neutral();
        vm.prank(solver);
        vm.expectRevert(abi.encodeWithSelector(RhSolverDesk.Slippage.selector, 2e18, 2e18 + 1));
        desk.repair(address(nvda), 200e6, 2e18 + 1, _buyRoute(200e6));
    }

    // ───────────────────────────── sweep ─────────────────────────────

    function test_sweep_sends_only_strays_to_the_treasury_and_reverts_on_nothing() public {
        vm.expectRevert(RhSolverDesk.Nothing.selector);
        desk.sweep(address(nvda));
        vm.expectRevert(RhSolverDesk.Nothing.selector);
        desk.sweep(address(0));
        tsla.mint(address(desk), 5e18); // any token, routed or not
        vm.deal(address(desk), 1 ether);
        vm.prank(stranger);
        desk.sweep(address(tsla));
        vm.prank(stranger);
        desk.sweep(address(0));
        assertEq(tsla.balanceOf(treasury), 5e18);
        assertEq(treasury.balance, 1 ether);
        assertEq(tsla.balanceOf(stranger), 0, "the caller gets nothing");
    }

    // ───────────────────────────── fuzz ─────────────────────────────

    /// The tag arithmetic: the result is the LARGEST amount not above `got` that carries the tag.
    function testFuzz_lockable(bytes32 orderId, uint256 got) public view {
        uint256 tag = uint256(orderId) & MASK;
        uint256 l = desk.lockable(orderId, got);
        if (got < tag) {
            assertEq(l, 0);
            return;
        }
        assertLe(l, got);
        assertEq(l & MASK, tag);
        assertLt(got - l, 1 << 40);
        // the next amount with this tag is above `got`
        unchecked {
            uint256 next = l + (1 << 40);
            assertTrue(next < l || next > got);
        }
    }

    /// P12 for single calls: any size, any price, any order id, any stray dust: neutral, tagged, nothing left approved.
    function testFuzz_buyAndLock_is_tagged_and_neutral(bytes32 orderId, uint256 usdgIn, uint256 px, uint64 strayStock, uint64 strayUsdg, uint64 strayEth)
        public
    {
        usdgIn = bound(usdgIn, 1e6, 25_000e6);
        px = bound(px, 5, 5_000); // dollars per share
        kyber.setRate(1e30 / px);
        nvda.mint(address(desk), strayStock);
        usdg.mint(address(desk), strayUsdg);
        vm.deal(address(desk), strayEth);
        uint256 got = usdgIn * (1e30 / px) / 1e18;
        uint256 tag = uint256(orderId) & MASK;
        vm.assume(got >= tag + (1 << 40));
        uint256 u0 = usdg.balanceOf(solver);
        uint256 c0 = nvda.balanceOf(nvdaRouter);
        vm.prank(solver);
        (, uint256 locked) = desk.buyAndLock{value: 3 * FEE}(orderId, address(nvda), usdgIn, 0, _buyRoute(usdgIn), SN_SOLVER);
        assertEq(locked & MASK, tag);
        assertLt(got - locked, 1 << 40);
        assertEq(nvda.balanceOf(nvdaRouter) - c0, locked);
        assertEq(nvda.balanceOf(solver), got - locked);
        assertEq(u0 - usdg.balanceOf(solver), usdgIn);
        assertEq(nvda.balanceOf(address(desk)), strayStock);
        assertEq(usdg.balanceOf(address(desk)), strayUsdg);
        assertEq(address(desk).balance, strayEth);
        assertEq(usdg.allowance(address(desk), address(kyber)), 0);
        assertEq(nvda.allowance(address(desk), nvdaRouter), 0);
    }
}

/// Random callers and call orders against the desk (spec §14.3 P12).
contract DeskHandler is Test {
    RhSolverDesk public desk;
    MockToken public usdg;
    MockToken public nvda;
    MockKyberRouter public kyber;
    address public router;
    address public treasury;
    uint256 public fee;
    bool public violated;
    string public why;
    uint256 public calls;
    uint256 internal seq;
    address[3] internal actors;

    constructor(RhSolverDesk d, MockToken u, MockToken n, MockKyberRouter k, address r, address t, uint256 f) {
        (desk, usdg, nvda, kyber, router, treasury, fee) = (d, u, n, k, r, t, f);
        for (uint256 i; i < 3; ++i) {
            actors[i] = address(uint160(0xA000 + i));
            vm.deal(actors[i], 100 ether);
            vm.startPrank(actors[i]);
            usdg.approve(address(desk), type(uint256).max);
            nvda.approve(address(desk), type(uint256).max);
            vm.stopPrank();
        }
    }

    function _route(address a, address b, uint256 amountIn) internal view returns (bytes memory) {
        KyberCheck.SwapExecutionParams memory p;
        p.desc = KyberCheck.SwapDescriptionV2({
            srcToken: a,
            dstToken: b,
            srcReceivers: new address[](0),
            srcAmounts: new uint256[](0),
            feeReceivers: new address[](0),
            feeAmounts: new uint256[](0),
            dstReceiver: address(desk),
            amount: amountIn,
            minReturnAmount: 1,
            flags: 0,
            permit: ""
        });
        return abi.encodeWithSelector(KyberCheck.SWAP, p);
    }

    struct Snap {
        uint256 s;
        uint256 u;
        uint256 e;
    }

    function _snap() internal view returns (Snap memory) {
        return Snap(nvda.balanceOf(address(desk)), usdg.balanceOf(address(desk)), address(desk).balance);
    }

    function _same(Snap memory a, string memory what) internal {
        Snap memory b = _snap();
        if (a.s != b.s || a.u != b.u || a.e != b.e) (violated, why) = (true, what);
        if (
            usdg.allowance(address(desk), address(kyber)) != 0 || nvda.allowance(address(desk), address(kyber)) != 0
                || nvda.allowance(address(desk), router) != 0
        ) (violated, why) = (true, "allowance left");
        ++calls;
    }

    function buy(uint256 who, uint256 usdgIn, uint256 px) external {
        address a = actors[who % 3];
        usdgIn = bound(usdgIn, 1e6, 5_000e6);
        kyber.setRate(1e30 / bound(px, 5, 5_000));
        usdg.mint(a, usdgIn);
        Snap memory s = _snap();
        vm.prank(a);
        try desk.buyAndLock{value: 2 * fee}(bytes32(++seq), address(nvda), usdgIn, 0, _route(address(usdg), address(nvda), usdgIn), bytes32(uint256(0x51))) {}
        catch {}
        _same(s, "buyAndLock moved the desk's balance");
    }

    function sell(uint256 who, uint256 amount, uint256 px) external {
        address a = actors[who % 3];
        amount = bound(amount, 1e12, 50e18);
        kyber.setRate(bound(px, 5, 5_000) * 1e6);
        nvda.mint(a, amount);
        Snap memory s = _snap();
        vm.prank(a);
        try desk.sell(bytes32(seq), address(nvda), amount, 0, _route(address(nvda), address(usdg), amount)) {} catch {}
        _same(s, "sell moved the desk's balance");
    }

    function repair(uint256 who, uint256 usdgIn) external {
        address a = actors[who % 3];
        usdgIn = bound(usdgIn, 1e6, 5_000e6);
        kyber.setRate(1e28);
        usdg.mint(a, usdgIn);
        Snap memory s = _snap();
        vm.prank(a);
        try desk.repair(address(nvda), usdgIn, 0, _route(address(usdg), address(nvda), usdgIn)) {} catch {}
        _same(s, "repair moved the desk's balance");
    }

    function donate(uint64 stock, uint64 dollars, uint64 eth) external {
        nvda.mint(address(desk), stock);
        usdg.mint(address(desk), dollars);
        vm.deal(address(desk), address(desk).balance + eth);
    }

    function sweep(uint8 which) external {
        address t = which % 3 == 0 ? address(nvda) : which % 3 == 1 ? address(usdg) : address(0);
        uint256 before = t == address(0) ? treasury.balance : IERC20(t).balanceOf(treasury);
        uint256 held = t == address(0) ? address(desk).balance : IERC20(t).balanceOf(address(desk));
        try desk.sweep(t) {
            uint256 aft = t == address(0) ? treasury.balance : IERC20(t).balanceOf(treasury);
            if (aft - before != held) (violated, why) = (true, "sweep paid something else");
        } catch {
            if (held != 0) (violated, why) = (true, "sweep reverted with a balance");
        }
    }
}

contract RhSolverDeskInvariantTest is StockRouteBase {
    RhSolverDesk desk;
    DeskHandler handler;
    address treasury = makeAddr("treasury");

    function setUp() public override {
        super.setUp();
        desk = new RhSolverDesk(address(route), KYBER_ID, treasury);
        handler = new DeskHandler(desk, usdg, nvda, kyber, nvdaRouter, treasury, FEE);
        targetContract(address(handler));
    }

    /// forge-config: default.invariant.runs = 24
    /// forge-config: default.invariant.depth = 40
    function invariant_P12_every_call_leaves_the_desk_balances_and_allowances_as_they_were() public view {
        assertFalse(handler.violated(), handler.why());
    }
}
