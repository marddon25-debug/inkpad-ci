// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {StockRouteBase} from "./StockRouteBase.sol";
import {
    MockToken,
    MockHypMailbox,
    MockIsm,
    MockVenue,
    MockKyberRouter,
    MockDepository
} from "./StockRouteMocks.sol";
import {RhStockRoute} from "../../src/stockroute/RhStockRoute.sol";
import {SStockGuardIsm} from "../../src/stockroute/SStockGuardIsm.sol";
import {RhBoxBase} from "../../src/stockroute/RhBoxBase.sol";
import {RhBuyBox} from "../../src/stockroute/RhBuyBox.sol";
import {RhKeeperRelay} from "../../src/stockroute/RhKeeperRelay.sol";
import {BuyOrder, SellOrder, BoxConfig, Venue, VENUE_KYBER, VENUE_GENERIC, IHypCollateral} from "../../src/stockroute/lib/Types.sol";
import {StockRouteBDeploy} from "../../script/StockRouteBDeploy.s.sol";
import {Vm} from "forge-std/Vm.sol";

/// The deploy script with its two outside inputs (the keeper list, the Starknet plan) given by the test instead of the
/// environment / a file, so tests of one contract cannot race on process-wide state. Everything else is the script.
contract CheckHarness is StockRouteBDeploy {
    string public planJson;

    function setPlan(string calldata j) external {
        planJson = j;
    }

    function _plan() internal view override returns (string memory path, string memory json) {
        return ("(test plan)", planJson);
    }

    address[] public relayOps;

    function setRelayOps(address[] calldata ops) external {
        relayOps = ops;
    }

    /// RELAY_OPERATORS, given by the test (audit round 3 R3-6)
    function _relayOperators() internal view override returns (address[] memory) {
        return relayOps;
    }

    function checkWith(address r, address[] calldata ks, string calldata expect) external {
        _cancun();
        _check(RhStockRoute(r), ks, expect, false);
    }
}

// ───────────────────────────── helpers ─────────────────────────────

/// Layerswap Depository stand-in with the read surface the deploy script's `check` calls.
contract ReviewCDepository is MockDepository {
    address[] internal solvers;

    function setSolver(address s) external {
        solvers.push(s);
    }

    function paused() external pure returns (bool) {
        return false;
    }

    function getWhitelistedAddresses() external view returns (address[] memory) {
        return solvers;
    }

    function isWhitelisted(address r) external view returns (bool) {
        for (uint256 i; i < solvers.length; ++i) {
            if (solvers[i] == r) return true;
        }
        return false;
    }
}

// Where a hostile lane constructor finds its victim (a fixed address, etched by the test).
address constant REVIEWC_TARGETS = address(uint160(uint256(keccak256("reviewC.evil.lane.targets"))));

contract ReviewCTargets {
    address public box;
    address public token;
    address public thief;

    function set(address b, address t, address th) external {
        (box, token, thief) = (b, t, th);
    }
}

/// A lane implementation whose constructor (run by RhStockRoute's CREATE2, msg.sender = the factory) tries to use the
/// factory's authority on an already-opened box.
contract ReviewCEvilLaneBox is RhBuyBox {
    bool public drained;

    constructor(BoxConfig memory c) RhBuyBox(c) {
        ReviewCTargets t = ReviewCTargets(REVIEWC_TARGETS);
        address[] memory toks = new address[](1);
        toks[0] = t.token();
        (bool ok,) = t.box().call(abi.encodeWithSignature("rescueTo(address[],address)", toks, t.thief()));
        drained = ok;
    }
}

// ───────────────────────────── 1. the deploy script's `check` ─────────────────────────────

/// Reviewer C. `test_C1`/`test_C2*` reproduced false-green `check` results and FAILED on the script they were written
/// against; after the fix (`check` asserts every lane, hook, rate limit and guard role, and ends in require) they
/// expect `check` to revert NOT GREEN and assert the bad state is real.
/// The real script/StockRouteBDeploy.s.sol `check`, run against a local world whose USDG, Mailbox and Layerswap
/// Depository sit at the script's pinned Robinhood addresses, so every line it prints is the line it would print on
/// mainnet for the same state.
contract ReviewCScriptCheckTest is StockRouteBase {
    address constant RH_USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;
    address constant RH_MAILBOX = 0x3a867fCfFeC2B790970eeBDC9023E75B0a172aa7;
    address constant RH_LS_DEPOSITORY = 0xE226E4825CB215aBaFAd98fdd400583eAb6a594f;
    address constant RH_NVDA = 0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC; // in the script's _v1() list
    bytes32 constant SCRIPT_CODE_HASH = 0x144597a7352e41385b1f6dfe7c639fe741d271560091c4f5da3575af7461219e;

    address constant RH_KYBER = 0x6131B5fae19EA4f9D964eAc0408E4408b66337b5; // the script's one venue
    CheckHarness script;

    function setUp() public override {
        vm.setEvmVersion("cancun");
        vm.warp(1_800_000_000);
        collateralCode = vm.parseBytes(vm.readFile("crosschain/hyperlane/HypERC20Collateral.hex"));
        assertEq(keccak256(collateralCode), SCRIPT_CODE_HASH, "the script pins this collateral bytecode");

        vm.etch(RH_MAILBOX, address(new MockHypMailbox(RH)).code);
        mailbox = MockHypMailbox(RH_MAILBOX);
        defaultIsm = new MockIsm();
        mailbox.setDefaultIsm(address(defaultIsm));
        mailbox.setFee(FEE);

        vm.etch(RH_USDG, address(new MockToken("Global Dollar", "USDG", 6)).code);
        usdg = MockToken(RH_USDG);
        vm.etch(RH_NVDA, address(new MockToken("NVIDIA", "NVDA", 18)).code);
        nvda = MockToken(RH_NVDA);
        tsla = new MockToken("Tesla", "TSLA", 18);

        vm.etch(RH_LS_DEPOSITORY, address(new ReviewCDepository()).code);
        ReviewCDepository(RH_LS_DEPOSITORY).setPullBps(10_000);
        ReviewCDepository(RH_LS_DEPOSITORY).setSolver(lsReceiver);
        depository = MockDepository(RH_LS_DEPOSITORY);

        vm.etch(RH_KYBER, address(new MockKyberRouter()).code);
        kyber = MockKyberRouter(RH_KYBER);
        kyber.setRate(PAR);
        kyber.setPayBps(10_000); // etched code has no storage: set what the constructor would have
        generic = new MockVenue();

        RhStockRoute.Config memory c = _config(100);
        c.rescueDelayEvm = 12 hours; // the script's default (audit L-1)
        c.feeBps = 50; // the script's default platform fee
        c.maxLsDeposit = 1_000e6; // the script's default per-deposit cap (round 2 L-4: `check` reads the exact value)
        route = new RhStockRoute(c);
        guard = route.ISM();
        vm.startPrank(owner);
        usdgRouter = route.deployRoute(address(usdg), SN_USDG, collateralCode, address(0), 10_000e6, 1 hours);
        nvdaRouter = route.deployRoute(address(nvda), SN_NVDA, collateralCode, address(0), 100e18, 1 hours);
        guard.setSaleShare(usdgRouter, 8_000);
        guard.setSaleShare(nvdaRouter, 8_000);
        route.setKeeper(keeperA, true);
        // audit L-4: Kyber is the only venue the kit enrolls
        route.addVenue(KYBER_ID, Venue(address(kyber), address(kyber), VENUE_KYBER, true));
        vm.stopPrank();
        vm.deal(keeperA, 100 ether);
        vm.deal(stranger, 100 ether);

        script = new CheckHarness();
        script.setPlan(_planJson());
    }

    /// What sn-deploy-plan.mjs writes, cut to what `check` reads: SnRhIsm, ZeroFeeHook, then the 17 tickers in the
    /// script's order (USDG 0, AAPL 1, ... NVDA 10).
    function _planJson() internal view returns (string memory j) {
        j = string.concat(
            '{"route":"', vm.toString(address(route)), '","collisionCheck":"read on Starknet (test plan)","items":[{},{}'
        );
        for (uint256 i; i < 17; ++i) {
            if (i == 0) j = string.concat(j, ",", _planItem(RH_USDG, SN_USDG));
            else if (i == 1) j = string.concat(j, ",", _planItem(RH_AAPL, SN_TSLA));
            else if (i == 10) j = string.concat(j, ",", _planItem(RH_NVDA, SN_NVDA));
            else j = string.concat(j, ",{}");
        }
        j = string.concat(j, "]}");
    }

    function _planItem(address token, bytes32 sn) internal view returns (string memory) {
        return string.concat(
            '{"token":"', vm.toString(token), '","router":"', vm.toString(route.routerAddress(collateralCode, token)),
            '","address":"', vm.toString(sn), '"}'
        );
    }

    function _keepers() internal view returns (address[] memory ks) {
        ks = new address[](1);
        ks[0] = keeperA;
    }

    function _checkNow(string memory expect) internal {
        script.checkWith(address(route), _keepers(), expect);
    }

    /// Control: the clean state prints ALL GREEN (see the Logs), so the harness is faithful.
    function test_C0_control_clean_state_prints_all_green() public {
        _checkNow("USDG,NVDA");
    }

    // ── audit 2026-12-11 L-2: what `check` printed ALL GREEN on without reading ──

    /// A second venue is permanent: `check` reads all 256 ids. (The generic kind can no longer be added at all, round 2
    /// L-3; a second Kyber-kind venue at another address is what is left to catch.)
    function test_L2_check_fails_on_an_unexpected_venue() public {
        vm.prank(owner);
        vm.expectRevert(RhStockRoute.BadVenue.selector);
        route.addVenue(GENERIC_ID, Venue(address(generic), address(generic), VENUE_GENERIC, true));
        vm.prank(owner);
        route.addVenue(GENERIC_ID, Venue(address(generic), address(generic), VENUE_KYBER, true));
        vm.expectRevert(bytes("NOT GREEN"));
        _checkNow("USDG,NVDA");
    }

    function test_L2_check_fails_when_venue_1_is_switched_off() public {
        vm.prank(guardian);
        route.disableVenue(KYBER_ID);
        vm.expectRevert(bytes("NOT GREEN"));
        _checkNow("USDG,NVDA");
    }

    function test_L2_check_fails_on_a_staged_owner_of_the_route() public {
        vm.prank(owner);
        route.transferOwnership(stranger);
        vm.expectRevert(bytes("NOT GREEN"));
        _checkNow("USDG,NVDA");
    }

    function test_L2_check_fails_on_a_staged_owner_of_the_guard() public {
        vm.prank(owner);
        guard.transferOwnership(stranger);
        vm.expectRevert(bytes("NOT GREEN"));
        _checkNow("USDG,NVDA");
    }

    function test_L2_check_fails_when_the_keeper_list_is_not_given() public {
        vm.expectRevert(bytes("NOT GREEN"));
        script.checkWith(address(route), new address[](0), "USDG,NVDA");
    }

    function test_L2_check_fails_on_an_extra_keeper_and_passes_for_the_list_really_there() public {
        vm.prank(owner);
        route.setKeeper(stranger, true);
        vm.expectRevert(bytes("NOT GREEN"));
        _checkNow("USDG,NVDA");
        address[] memory ks = new address[](2);
        (ks[0], ks[1]) = (stranger, keeperA);
        script.checkWith(address(route), ks, "USDG,NVDA");
    }

    function test_L2_check_fails_on_a_missing_route() public {
        vm.expectRevert(bytes("NOT GREEN")); // TSLA expected, not deployed
        _checkNow("USDG,NVDA,TSLA");
    }

    function test_L2_check_fails_on_a_route_that_is_not_expected() public {
        vm.expectRevert(bytes("NOT GREEN")); // NVDA deployed, not expected
        _checkNow("USDG");
    }

    function test_L2_check_fails_when_the_plan_was_not_read() public {
        script.setPlan(""); // the enrolment could not be compared, so not green
        vm.expectRevert(bytes("NOT GREEN"));
        _checkNow("USDG,NVDA");
    }

    function test_L2_check_fails_on_a_route_outside_the_17() public {
        vm.prank(owner); // only the route count shows it
        route.deployRoute(address(tsla), SN_TSLA, collateralCode, address(0), 1e18, 1 hours);
        vm.expectRevert(bytes("NOT GREEN"));
        _checkNow("USDG,NVDA");
    }

    function test_L2_check_fails_when_a_router_is_enrolled_to_another_s_token_than_planned() public {
        vm.etch(RH_AAPL, address(tsla).code);
        vm.startPrank(owner);
        address r = route.deployRoute(RH_AAPL, SN_NVDA, collateralCode, address(0), 100e18, 1 hours); // plan: SN_TSLA
        guard.setSaleShare(r, 8_000);
        vm.stopPrank();
        vm.expectRevert(bytes("NOT GREEN"));
        _checkNow("USDG,AAPL,NVDA");
    }

    function test_L2_check_passes_the_same_route_enrolled_as_planned() public {
        _aaplRoute(address(0), 100e18, 1 hours);
        _checkNow("USDG,AAPL,NVDA");
    }

    function test_FEE_check_fails_when_the_fee_is_not_the_expected_one() public {
        vm.prank(owner);
        route.setFeeBps(100); // the owner changed it: check must be told (ROUTEB_FEE_BPS) or it is not green
        vm.expectRevert(bytes("NOT GREEN"));
        _checkNow("USDG,NVDA");
    }

    // ── round 2 L-4: what `check` still printed ALL GREEN on ──

    function test_R2L4_check_fails_on_a_queued_loosen() public {
        vm.prank(owner);
        guard.queueLoosen(nvdaRouter, type(uint128).max, 1 hours); // applies itself in 2 days unless cancelled
        vm.expectRevert(bytes("NOT GREEN"));
        _checkNow("USDG,NVDA");
        vm.prank(guardian);
        guard.cancelLoosen(nvdaRouter);
        _checkNow("USDG,NVDA");
    }

    function test_R2L4_check_fails_while_the_guard_is_paused() public {
        vm.prank(pauser);
        guard.pause(uint64(vm.getBlockTimestamp() + 1 hours));
        vm.expectRevert(bytes("NOT GREEN"));
        _checkNow("USDG,NVDA");
    }

    function test_R2L4_check_fails_on_a_deposit_cap_other_than_expected() public {
        vm.prank(owner);
        route.setMaxLsDeposit(100_000e6); // inside the bound: used to pass
        vm.expectRevert(bytes("NOT GREEN"));
        _checkNow("USDG,NVDA");
    }

    function test_R2L4_check_fails_on_an_offline_plan() public {
        string memory j = _planJson();
        script.setPlan(vm.replace(j, "read on Starknet (test plan)", "SKIPPED (--offline): the addresses were NOT read on Starknet"));
        vm.expectRevert(bytes("NOT GREEN"));
        _checkNow("USDG,NVDA");
        script.setPlan(vm.replace(j, ',"collisionCheck":"read on Starknet (test plan)"', ""));
        vm.expectRevert(bytes("NOT GREEN"));
        _checkNow("USDG,NVDA");
    }

    function test_R2L4_check_reads_a_relay_keeper_and_its_owner() public {
        RhKeeperRelay relay = new RhKeeperRelay(route, owner); // owned by the route's owner: one key, two roles
        vm.prank(owner);
        route.setKeeper(address(relay), true);
        address[] memory ks = new address[](2);
        ks[0] = keeperA;
        ks[1] = address(relay);
        vm.expectRevert(bytes("NOT GREEN"));
        script.checkWith(address(route), ks, "USDG,NVDA");
        RhKeeperRelay good = new RhKeeperRelay(route, makeAddr("keeperColdKey"));
        vm.startPrank(owner);
        route.setKeeper(address(relay), false);
        route.setKeeper(address(good), true);
        vm.stopPrank();
        ks[1] = address(good);
        // audit round 3 R3-6: with a relay keeper the operator list is required
        vm.expectRevert(bytes("NOT GREEN"));
        script.checkWith(address(route), ks, "USDG,NVDA");
        vm.prank(makeAddr("keeperColdKey"));
        good.setOperator(keeperA, true);
        address[] memory ops = new address[](1);
        ops[0] = keeperA;
        script.setRelayOps(ops);
        script.checkWith(address(route), ks, "USDG,NVDA");
    }

    /// audit round 3 R3-6: the guard's pauser as a relay operator (one hot key that fills, pauses and vetoes) is a FAIL,
    /// whether or not RELAY_OPERATORS names it; a listed operator that is not set is a FAIL too.
    function test_R3_6_check_fails_when_the_pauser_is_a_relay_operator() public {
        RhKeeperRelay good = new RhKeeperRelay(route, makeAddr("keeperColdKey"));
        vm.prank(owner);
        route.setKeeper(address(good), true);
        address[] memory ks = new address[](2);
        ks[0] = keeperA;
        ks[1] = address(good);
        vm.startPrank(makeAddr("keeperColdKey"));
        good.setOperator(keeperA, true);
        good.setOperator(pauser, true);
        vm.stopPrank();
        address[] memory ops = new address[](1);
        ops[0] = keeperA;
        script.setRelayOps(ops);
        vm.expectRevert(bytes("NOT GREEN"));
        script.checkWith(address(route), ks, "USDG,NVDA");
        vm.prank(makeAddr("keeperColdKey"));
        good.setOperator(pauser, false);
        script.checkWith(address(route), ks, "USDG,NVDA");
        ops[0] = makeAddr("notAnOperator");
        script.setRelayOps(ops);
        vm.expectRevert(bytes("NOT GREEN"));
        script.checkWith(address(route), ks, "USDG,NVDA");
    }

    /// audit round 3 R3-5 / R3-11: an open sale reserve (no announcement for 7 days) is a FAIL, not a note; one
    /// announcement (the keeper's heartbeat) makes it green again.
    function test_R3_5_check_fails_while_the_reserve_is_open() public {
        vm.warp(vm.getBlockTimestamp() + 7 days + 1);
        assertTrue(guard.reserveOpen());
        vm.expectRevert(bytes("NOT GREEN"));
        _checkNow("USDG,NVDA");
        SellOrder memory hb = _sellOrder(1, 0, 0);
        hb.deadline = uint64(vm.getBlockTimestamp());
        hb.lsExpiry = uint64(vm.getBlockTimestamp());
        vm.prank(keeperA);
        route.expectRelease(hb);
        _checkNow("USDG,NVDA");
    }

    /// audit round 3 R3-11: the code comparison sees a different implementation behind a known address.
    function test_R3_11_check_fails_when_the_guard_code_is_not_the_built_one() public {
        vm.etch(address(guard), address(new MockIsm()).code);
        vm.expectRevert();
        _checkNow("USDG,NVDA");
    }

    function test_L2_check_fails_on_a_missing_sale_reserve() public {
        vm.prank(owner);
        guard.setSaleShare(nvdaRouter, 0);
        vm.expectRevert(bytes("NOT GREEN"));
        _checkNow("USDG,NVDA");
    }

    // ── audit L-3 / L-4: the owner may be a Safe; `wire` enrolls Kyber only ──

    /// With a contract owner, `wire` sends nothing: it simulates as the owner and writes a Safe batch. After it the
    /// only venue is Kyber (id 1) and id 2 (the generic LI.FI venue of the old kit) is empty.
    function test_L3_L4_wire_with_a_safe_owner_writes_a_batch_and_enrolls_kyber_only() public {
        vm.chainId(4663);
        address safe = address(new MockIsm()); // any contract stands in for the Safe
        RhStockRoute.Config memory c = _config(100);
        c.owner = safe;
        RhStockRoute r2 = new RhStockRoute(c);
        script.wire(address(r2), keeperA);
        assertTrue(r2.keeper(keeperA));
        assertEq(r2.venue(1).router, RH_KYBER);
        assertEq(r2.venue(2).router, address(0), "no generic venue");
        // the batch file holds the two owner calls
        string memory path = _safeWireFile();
        string memory j = vm.readFile(path);
        vm.removeFile(path);
        assertEq(vm.parseJsonAddress(j, ".transactions[0].to"), address(r2));
        assertEq(vm.parseJsonBytes(j, ".transactions[0].data"), abi.encodeCall(r2.setKeeper, (keeperA, true)));
        assertEq(
            vm.parseJsonBytes(j, ".transactions[1].data"),
            abi.encodeCall(r2.addVenue, (1, Venue(RH_KYBER, RH_KYBER, VENUE_KYBER, true)))
        );
        // the keeper may not be the owner, the guardian or the pauser
        vm.expectRevert(bytes("keeper must be its own key"));
        script.wire(address(r2), guardian);
    }

    function _safeWireFile() internal view returns (string memory path) {
        Vm.DirEntry[] memory all = vm.readDir("script/stockroute/out");
        for (uint256 i; i < all.length; ++i) {
            if (vm.indexOf(all[i].path, "safe-wire-") != type(uint256).max) return all[i].path;
        }
        revert("no Safe batch file was written");
    }

    /// The script prints "ok  lane 0 on, no other lane (fast lane not added)" and ALL GREEN, and the deploy doc
    /// (STOCK_ROUTE_B_DEPLOY.md §5) says `check` reads "lane 0 on and no other lane". It only reads laneOn(1):
    /// a lane 2 that is added AND switched on (taking keeper fills right now) passes, as does an added lane 1.
    function test_C1_check_prints_all_green_while_another_lane_is_added_and_filling() public {
        vm.startPrank(owner);
        route.addLane(1, type(RhBuyBox).creationCode, ""); // added (off)
        route.addLane(2, type(RhBuyBox).creationCode, ""); // added
        route.setLane(2, true); // and live
        vm.stopPrank();

        // lane 2 really fills
        BuyOrder memory o = _buyOrder(10e6);
        o.lane = 2;
        _fund(route.buyBoxOf(o), 20e6);
        _buy(o);

        // fixed: check reads lanes 1-255 and ends in require (was: "ok  lane 0 on, no other lane" + ALL GREEN)
        vm.expectRevert(bytes("NOT GREEN"));
        _checkNow("USDG,NVDA");
        assertTrue(route.laneOf(2).buyImpl != address(0), "the bad state is real: lane 2 added, on, filled");
    }

    address constant RH_AAPL = 0xaF3D76f1834A1d425780943C99Ea8A608f8a93f9; // in the script's _v1() list

    function _aaplRoute(address hook, uint128 capacity, uint64 window) internal returns (address r) {
        vm.etch(RH_AAPL, address(tsla).code);
        vm.prank(owner);
        r = route.deployRoute(RH_AAPL, SN_TSLA, collateralCode, hook, capacity, window);
        vm.prank(owner);
        guard.setSaleShare(r, 8_000);
    }

    /// Design §13 step 8: the verify "must print ALL GREEN: owners 0, ISMs, hooks, ... limits". `check` never reads
    /// a router's hook (permanent per route; D2 = the mailbox default, 0). `addRoute` takes it from a generic `HOOK`
    /// env var, so a stray value deploys a permanent non-default hook and `check` still says "ok route AAPL".
    function test_C2a_check_passes_a_route_with_a_non_default_hook() public {
        vm.etch(address(0xBEEF), address(defaultIsm).code); // any contract: deployRoute only asks for code
        address r = _aaplRoute(address(0xBEEF), 100e18, 1 hours);
        vm.expectRevert(bytes("NOT GREEN")); // fixed: check asserts hook = ROUTEB_HOOK (default 0)
        _checkNow("USDG,AAPL,NVDA");
        assertEq(IHypCollateral(r).hook(), address(0xBEEF), "the bad state is real: a permanent non-default hook");
    }

    /// Same list, "limits": `check` only PRINTS capacity/window. A route with an unlimited bucket (the redemption cap
    /// is the only on-chain bound on a Starknet-validator forgery, R2) and the longest window prints ok + ALL GREEN.
    function test_C2b_check_passes_a_route_with_no_rate_limit() public {
        address r = _aaplRoute(address(0), type(uint128).max, 30 days);
        vm.expectRevert(bytes("NOT GREEN")); // fixed: window 1 h and capacity <= ceiling are asserted
        _checkNow("USDG,AAPL,NVDA");
        (,, uint64 window,) = guard.bucket(r);
        assertTrue(guard.capacityOf(r) == type(uint128).max && window == 30 days, "the bad state is real: an unlimited bucket");
    }

    /// `check` prints "ok  guardian separate from owner and keeper" from RhStockRoute's guardian only, which the
    /// route already enforces on-chain (setKeeper/setGuardian), so that line can never fail. The guard's guardian
    /// (it can unpause releases, cancel loosens and is the D4 key on the release path) is never read: the owner can
    /// hand it to the keeper hot key (SStockGuardIsm.setGuardian has no keeper check) and check stays ALL GREEN.
    function test_C2c_check_never_reads_the_guard_guardian() public {
        vm.prank(owner);
        guard.setGuardian(keeperA);
        vm.prank(owner);
        vm.expectRevert(RhStockRoute.BadConfig.selector);
        route.setGuardian(keeperA); // the route refuses this; the guard does not
        vm.expectRevert(bytes("NOT GREEN")); // fixed: check asserts the guard's own guardian/owner/pauser roles
        _checkNow("USDG,NVDA");
        assertTrue(route.keeper(guard.guardian()), "the bad state is real: the guard's guardian is the keeper");
    }
}

// ───────────────────────────── 2. soundness probes (expected to PASS) ─────────────────────────────

contract ReviewCSoundTest is StockRouteBase {
    /// A lane constructor runs with msg.sender = RhStockRoute, but the calls it makes come from the new contract, so
    /// it cannot use the factory's authority on an existing box.
    function test_SOUND_lane_constructor_cannot_act_as_the_factory() public {
        bytes32 user = USER;
        usdg.mint(route.homeBoxOf(user), 5e6);
        vm.prank(keeperA); // inside the grace a home flush is the keeper's (audit H1)
        route.flushHome{value: FEE}(user, address(usdg)); // opens the home box
        address home = route.homeBoxOf(user);
        assertGt(home.code.length, 0);
        usdg.mint(home, 700e6); // a later Layerswap refund waits in the opened box
        vm.etch(REVIEWC_TARGETS, address(new ReviewCTargets()).code);
        ReviewCTargets(REVIEWC_TARGETS).set(home, address(usdg), stranger);
        vm.prank(owner);
        (address impl,) = route.addLane(9, type(ReviewCEvilLaneBox).creationCode, "");
        assertFalse(ReviewCEvilLaneBox(payable(impl)).drained());
        assertEq(usdg.balanceOf(home), 700e6);
        assertEq(usdg.balanceOf(stranger), 0);
    }

    /// processAndSell with a message for ANOTHER box: the delivery stands, the named sale fails softly, nothing moves.
    function test_SOUND_relay_unrelated_message_moves_nothing() public {
        RhKeeperRelay relay = new RhKeeperRelay(route, owner);
        vm.startPrank(owner);
        relay.setOperator(keeperA, true);
        route.setKeeper(address(relay), true);
        vm.stopPrank();
        nvda.mint(nvdaRouter, 10e18);
        SellOrder memory o = _sellOrder(1e18, 99e6, 98e6);
        address box = route.sellBoxOf(o);
        address other = makeAddr("someoneElsesSellBox");
        bytes memory m = mailbox.messageFrom(SN, SN_NVDA, nvdaRouter, abi.encodePacked(bytes32(uint256(uint160(other))), uint256(1e18)));
        bytes memory r = _kyberRoute(address(nvda), address(usdg), 1e18, box);
        vm.prank(keeperA);
        (bool sold,) = relay.processAndSell("", m, o, KYBER_ID, r, 0);
        assertFalse(sold);
        assertEq(nvda.balanceOf(other), 1e18);
        assertEq(nvda.balanceOf(box), 0);
        assertEq(depository.count(), 0);
    }
}
