// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {SStockGuardIsm} from "../../src/stockroute/SStockGuardIsm.sol";
import {SN_DOMAIN} from "../../src/stockroute/lib/Types.sol";
import {MockHypMailbox, MockIsm} from "./StockRouteMocks.sol";

/// T-F8: SStockGuardIsm alone (this test contract plays RhStockRoute = FACTORY).
contract SStockGuardIsmTest is Test {
    uint32 constant SN = SN_DOMAIN;
    MockHypMailbox mailbox;
    MockIsm defaultIsm;
    SStockGuardIsm guard;
    address owner = makeAddr("owner");
    address guardian = makeAddr("guardian");
    address pauser = makeAddr("pauser");
    address routerA = makeAddr("routerA");
    address routerB = makeAddr("routerB");
    uint128 constant CAP = 100e18;
    uint64 constant WINDOW = 1 hours;

    function setUp() public {
        vm.warp(1_800_000_000);
        mailbox = new MockHypMailbox(4663);
        defaultIsm = new MockIsm();
        mailbox.setDefaultIsm(address(defaultIsm));
        guard = new SStockGuardIsm(address(mailbox), owner, guardian, pauser, 3 days, 2 days);
        guard.registerRouter(routerA, CAP, WINDOW);
        guard.registerRouter(routerB, 5e6, WINDOW);
    }

    /// This contract plays RhStockRoute: since round 2 L-5 the guard asks its factory whether a new pauser is a keeper.
    function keeper(address) external pure returns (bool) {
        return false;
    }

    function _msg(uint32 origin, address recipient, uint256 amount) internal returns (bytes memory) {
        return mailbox.messageFrom(origin, bytes32(uint256(0xabc)), recipient, abi.encodePacked(bytes32(uint256(0x123)), amount));
    }

    function _verify(bytes memory m) internal returns (bool) {
        vm.prank(address(mailbox));
        return guard.verify("", m);
    }

    function test_moduleType_is_routing_and_routes_to_the_live_default_ism() public {
        assertEq(guard.moduleType(), 1);
        assertEq(guard.route(_msg(SN, routerA, 1)), address(defaultIsm));
        MockIsm other = new MockIsm();
        mailbox.setDefaultIsm(address(other)); // Hyperlane rotates its default ISM: we follow, nobody else can steer it
        assertEq(guard.route(_msg(SN, routerA, 1)), address(other));
        bytes memory wrong = _msg(1, routerA, 1);
        vm.expectRevert(SStockGuardIsm.WrongOrigin.selector);
        guard.route(wrong);
    }

    function test_verify_only_from_the_mailbox() public {
        bytes memory m = _msg(SN, routerA, 1e18);
        vm.expectRevert(SStockGuardIsm.OnlyMailbox.selector);
        guard.verify("", m);
        vm.prank(routerA);
        vm.expectRevert(SStockGuardIsm.OnlyMailbox.selector);
        guard.verify("", m);
        assertEq(guard.available(routerA), CAP); // nothing consumed
    }

    function test_origin_and_recipient_checks() public {
        assertFalse(_verify(_msg(1, routerA, 1)), "wrong origin");
        assertFalse(_verify(_msg(4663, routerA, 1)), "own origin");
        assertFalse(_verify(_msg(SN, makeAddr("unknown"), 1)), "unregistered recipient");
        assertTrue(_verify(_msg(SN, address(this), 0)), "FACTORY (rescues) passes through");
        assertTrue(_verify(_msg(SN, routerA, 1)), "registered router");
        // a short body for a router: false, not a revert
        assertFalse(_verify(mailbox.messageFrom(SN, bytes32(0), routerA, hex"01")));
    }

    function test_defers_to_the_default_ism() public {
        defaultIsm.set(false);
        assertFalse(_verify(_msg(SN, routerA, 1e18)));
        defaultIsm.set(true);
        uint256 c0 = defaultIsm.calls();
        assertTrue(_verify(_msg(SN, routerA, 1e18)));
        assertEq(defaultIsm.calls(), c0 + 1);
    }

    function test_bucket_consumes_and_refills_linearly() public {
        assertTrue(_verify(_msg(SN, routerA, 60e18)));
        assertEq(guard.available(routerA), 40e18);
        assertFalse(_verify(_msg(SN, routerA, 41e18)), "over the level");
        assertTrue(_verify(_msg(SN, routerA, 40e18)));
        assertEq(guard.available(routerA), 0);
        vm.warp(vm.getBlockTimestamp() + 15 minutes); // a quarter window refills a quarter of the capacity
        assertEq(guard.available(routerA), 25e18);
        assertFalse(_verify(_msg(SN, routerA, 25e18 + 1)));
        assertTrue(_verify(_msg(SN, routerA, 25e18)));
        vm.warp(vm.getBlockTimestamp() + 10 hours);
        assertEq(guard.available(routerA), CAP, "never above capacity");
        assertFalse(_verify(_msg(SN, routerA, CAP + 1)), "a single message above capacity waits for a loosen");
        // buckets are per router
        assertEq(guard.available(routerB), 5e6);
    }

    function test_frequent_calls_do_not_round_the_refill_away() public {
        // tiny capacity: 3,600 units per hour = 1 unit per second; calls every 0.5 s-equivalent must still refill
        guard.registerRouter(address(0xC0FFEE), 3_600, 1 hours);
        assertTrue(_verify(_msg(SN, address(0xC0FFEE), 3_600)));
        for (uint256 i; i < 10; ++i) {
            vm.warp(vm.getBlockTimestamp() + 1);
            assertTrue(_verify(_msg(SN, address(0xC0FFEE), 1)));
        }
    }

    function test_pause_blocks_expires_and_never_shortens() public {
        vm.prank(pauser);
        guard.pause(uint64(vm.getBlockTimestamp() + 1 days));
        assertFalse(_verify(_msg(SN, routerA, 1)));
        assertFalse(_verify(_msg(SN, address(this), 0)), "rescues pause too");
        vm.prank(pauser);
        guard.pause(uint64(vm.getBlockTimestamp() + 1 hours)); // shorter: ignored
        assertEq(guard.pausedUntil(), vm.getBlockTimestamp() + 1 days);
        vm.prank(pauser);
        vm.expectRevert(SStockGuardIsm.PauseTooLong.selector);
        guard.pause(uint64(vm.getBlockTimestamp() + 3 days + 1));
        vm.prank(pauser);
        vm.expectRevert(SStockGuardIsm.Unauthorized.selector);
        guard.unpause();
        vm.warp(vm.getBlockTimestamp() + 1 days);
        assertTrue(_verify(_msg(SN, routerA, 1)), "the pause expires by itself");
        vm.prank(guardian);
        guard.pause(uint64(vm.getBlockTimestamp() + 3 days));
        vm.prank(guardian);
        guard.unpause();
        assertTrue(_verify(_msg(SN, routerA, 1)));
        vm.prank(makeAddr("nobody"));
        vm.expectRevert(SStockGuardIsm.Unauthorized.selector);
        guard.pause(uint64(vm.getBlockTimestamp() + 1));
    }

    function test_tighten_is_instant_and_only_down() public {
        vm.prank(guardian);
        vm.expectRevert(SStockGuardIsm.NotTighter.selector);
        guard.tighten(routerA, CAP + 1);
        vm.prank(guardian);
        guard.tighten(routerA, 10e18);
        assertEq(guard.available(routerA), 10e18);
        assertFalse(_verify(_msg(SN, routerA, 10e18 + 1)));
        vm.prank(pauser);
        vm.expectRevert(SStockGuardIsm.Unauthorized.selector);
        guard.tighten(routerA, 0);
        vm.prank(guardian);
        guard.tighten(routerA, 0); // a per-route kill switch
        vm.warp(vm.getBlockTimestamp() + 1 days);
        assertFalse(_verify(_msg(SN, routerA, 1)));
    }

    function test_loosen_waits_and_the_guardian_can_cancel() public {
        vm.prank(guardian);
        vm.expectRevert(SStockGuardIsm.Unauthorized.selector);
        guard.queueLoosen(routerA, 1_000e18, WINDOW);
        vm.prank(owner);
        guard.queueLoosen(routerA, 1_000e18, WINDOW);
        vm.expectRevert(SStockGuardIsm.TooEarly.selector);
        guard.applyLoosen(routerA);
        vm.warp(vm.getBlockTimestamp() + 2 days - 1);
        vm.expectRevert(SStockGuardIsm.TooEarly.selector);
        guard.applyLoosen(routerA);
        vm.warp(vm.getBlockTimestamp() + 1);
        guard.applyLoosen(routerA); // anyone
        (uint128 cap,,,) = guard.bucket(routerA);
        assertEq(cap, 1_000e18);
        // queue again; the guardian's tighten cancels it
        vm.prank(owner);
        guard.queueLoosen(routerA, 5_000e18, WINDOW);
        vm.prank(guardian);
        guard.tighten(routerA, 100e18);
        vm.warp(vm.getBlockTimestamp() + 3 days);
        vm.expectRevert(SStockGuardIsm.NoPending.selector);
        guard.applyLoosen(routerA);
        vm.prank(owner);
        guard.queueLoosen(routerA, 5_000e18, WINDOW);
        vm.prank(guardian);
        guard.cancelLoosen(routerA);
        vm.warp(vm.getBlockTimestamp() + 3 days);
        vm.expectRevert(SStockGuardIsm.NoPending.selector);
        guard.applyLoosen(routerA);
    }

    function test_only_the_factory_registers_once() public {
        vm.prank(owner);
        vm.expectRevert(SStockGuardIsm.Unauthorized.selector);
        guard.registerRouter(makeAddr("x"), 1, WINDOW);
        vm.expectRevert(SStockGuardIsm.AlreadyRegistered.selector);
        guard.registerRouter(routerA, 1, WINDOW);
        vm.expectRevert(SStockGuardIsm.BadConfig.selector);
        guard.registerRouter(makeAddr("y"), 1, 0);
    }

    function test_roles() public {
        vm.prank(guardian);
        guard.setPauser(address(0)); // the guardian may revoke a leaked pauser key
        assertEq(guard.pauser(), address(0));
        vm.prank(guardian);
        vm.expectRevert(SStockGuardIsm.Unauthorized.selector);
        guard.setPauser(makeAddr("p2"));
        vm.prank(owner);
        guard.setPauser(makeAddr("p2"));
        vm.prank(guardian);
        vm.expectRevert(SStockGuardIsm.Unauthorized.selector);
        guard.setGuardian(guardian);
        address o2 = makeAddr("o2");
        vm.prank(owner);
        guard.transferOwnership(o2);
        assertEq(guard.owner(), owner);
        vm.prank(o2);
        guard.acceptOwnership();
        assertEq(guard.owner(), o2);
    }

    /// Fuzz: what is available after consuming `x` and waiting `dt` is exactly min(cap, cap - x + dt*cap/window).
    function testFuzz_refill_math(uint128 cap, uint64 window, uint256 x, uint32 dt) public {
        cap = uint128(bound(cap, 1, type(uint128).max / 2));
        window = uint64(bound(window, 1 minutes, 30 days));
        address r = makeAddr("fuzzRouter");
        guard.registerRouter(r, cap, window);
        x = bound(x, 0, cap);
        assertTrue(_verify(_msg(SN, r, x)));
        vm.warp(vm.getBlockTimestamp() + dt);
        uint256 expect = uint256(cap) - x + uint256(dt) * cap / window;
        if (expect > cap) expect = cap;
        assertEq(guard.available(r), expect);
        assertFalse(_verify(_msg(SN, r, expect + 1)));
        if (expect > 0) assertTrue(_verify(_msg(SN, r, expect)));
    }
}

/// I6 as an invariant: over any history, what a router released <= capacity + capacity * elapsed / window; nothing passes
/// while paused; nothing passes from anyone but the mailbox.
contract GuardHandler is Test {
    SStockGuardIsm public guard;
    MockHypMailbox public mailbox;
    address public router;
    uint256 public consumed;
    uint256 public start;
    uint256 public passedWhilePaused;
    uint256 public strangerPassed;
    address pauser;

    constructor(SStockGuardIsm g, MockHypMailbox m, address r, address p) {
        guard = g;
        mailbox = m;
        router = r;
        pauser = p;
        start = vm.getBlockTimestamp();
    }

    function relay(uint256 amount) external {
        amount = bound(amount, 0, 150e18);
        bytes memory m = mailbox.messageFrom(SN_DOMAIN, bytes32(uint256(1)), router, abi.encodePacked(bytes32(uint256(2)), amount));
        bool paused = guard.paused();
        vm.prank(address(mailbox));
        bool ok = guard.verify("", m);
        if (ok) {
            consumed += amount;
            if (paused) passedWhilePaused++;
        }
    }

    function strangerVerify(uint256 amount) external {
        bytes memory m = mailbox.messageFrom(SN_DOMAIN, bytes32(uint256(1)), router, abi.encodePacked(bytes32(uint256(2)), amount));
        try guard.verify("", m) returns (bool ok) {
            if (ok) strangerPassed++;
        } catch {}
    }

    function warp(uint256 dt) external {
        vm.warp(vm.getBlockTimestamp() + bound(dt, 0, 2 hours));
    }

    function pause(uint256 dt) external {
        vm.prank(pauser);
        guard.pause(uint64(vm.getBlockTimestamp() + bound(dt, 1, 3 days)));
    }
}

contract SStockGuardIsmInvariantTest is Test {
    MockHypMailbox mailbox;
    SStockGuardIsm guard;
    GuardHandler handler;
    address router = makeAddr("router");
    address pauser = makeAddr("pauser");
    uint128 constant CAP = 100e18;
    uint64 constant WINDOW = 1 hours;

    function setUp() public {
        vm.warp(1_800_000_000);
        mailbox = new MockHypMailbox(4663);
        MockIsm d = new MockIsm();
        mailbox.setDefaultIsm(address(d));
        guard = new SStockGuardIsm(address(mailbox), makeAddr("owner"), makeAddr("guardian"), pauser, 3 days, 2 days);
        guard.registerRouter(router, CAP, WINDOW);
        handler = new GuardHandler(guard, mailbox, router, pauser);
        targetContract(address(handler));
    }

    /// forge-config: default.invariant.runs = 64
    /// forge-config: default.invariant.depth = 64
    function invariant_I6_release_rate_is_bounded() public view {
        uint256 elapsed = vm.getBlockTimestamp() - handler.start();
        assertLe(handler.consumed(), uint256(CAP) + elapsed * CAP / WINDOW);
    }

    /// forge-config: default.invariant.runs = 64
    /// forge-config: default.invariant.depth = 64
    function invariant_I6_paused_and_strangers_never_pass() public view {
        assertEq(handler.passedWhilePaused(), 0);
        assertEq(handler.strangerPassed(), 0);
    }
}
