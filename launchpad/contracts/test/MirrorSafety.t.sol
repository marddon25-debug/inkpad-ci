// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {MirrorHub} from "../src/mirror/MirrorHub.sol";
import {MirrorHubBase} from "../src/mirror/MirrorHubBase.sol";
import {MirrorToken} from "../src/mirror/MirrorToken.sol";
import {MirrorDesk} from "../src/mirror/MirrorDesk.sol";
import {MirrorOracle, MirrorPriceFeed} from "../src/mirror/MirrorOracle.sol";
import {RateLimit} from "../src/mirror/RateLimit.sol";
import {MockRouter, USDCMock} from "./Mirror.t.sol";

function one(address a) pure returns (address[] memory r) {
    r = new address[](1);
    r[0] = a;
}

/// The defense-in-depth layer: what a forged CCIP message, a stolen price-reporter key, or a stolen
/// quote key can still do (bounded), and what the guardian can stop at once.
contract MirrorSafetyTest is Test {
    uint64 constant SOL = 124615329519749607;
    bytes32 constant SENDER = bytes32(uint256(0xAA02));
    bytes32 constant TSLAX = bytes32(uint256(0xBB01));

    MockRouter router;
    MirrorHub hub;
    MirrorToken tsla;
    MirrorOracle oracle;
    MirrorDesk desk;
    USDCMock usdc;
    address owner = makeAddr("owner");
    address guardian = makeAddr("guardian");
    address reporter = makeAddr("reporter");
    address alice = makeAddr("alice");
    uint256 signerKey = 0xA11CE;

    function setUp() public {
        vm.warp(1_800_000_000);
        router = new MockRouter();
        hub = new MirrorHub(address(router), SOL, owner, guardian);
        usdc = new USDCMock();
        vm.startPrank(owner);
        hub.wireVault(bytes32(uint256(1)), SENDER, bytes32(uint256(3)), bytes32(uint256(4)));
        tsla = MirrorToken(hub.listStock("Uni Tesla", "UniTSLA", 8, TSLAX, bytes32(uint256(5)), bytes32(uint256(6)), bytes32(uint256(7))));
        oracle = new MirrorOracle(owner, guardian, reporter);
        oracle.configure(one(address(tsla)), 1 hours);
        oracle.deployFeed(address(tsla), "UniTSLA / USD");
        address[] memory hubs = new address[](1);
        hubs[0] = address(hub);
        desk = new MirrorDesk(address(usdc), hubs, owner, vm.addr(signerKey), owner, 30, address(oracle));
        vm.stopPrank();
    }

    uint64 depositSeq = 1;

    /// Each MINT is its own deposit (a re-delivered MINT with the same id is refused, v3).
    function _mint(address to, uint256 amount) internal {
        router.deliver(address(hub), SOL, abi.encodePacked(SENDER), abi.encode(uint8(1), TSLAX, to, amount, depositSeq++));
    }

    function _push(uint128 p) internal {
        address[] memory t = new address[](1);
        uint128[] memory ps = new uint128[](1);
        uint64[] memory ts = new uint64[](1);
        (t[0], ps[0], ts[0]) = (address(tsla), p, uint64(vm.getBlockTimestamp()));
        (uint256 cur,,) = oracle.priceOf(address(tsla));
        if (cur == 0) {
            vm.prank(guardian); // a feed's first price comes from the guardian
            oracle.confirmPrice(t[0], p, ts[0]);
            return;
        }
        vm.prank(reporter);
        oracle.push(t, ps, ts);
    }

    // ---------------------------------------------------------------- mint limit

    function test_unset_mint_limit_mints_nothing() public {
        vm.expectRevert(abi.encodeWithSelector(RateLimit.RateLimited.selector, 0));
        _mint(alice, 1);
    }

    function test_forged_mints_are_capped_then_land_after_refill() public {
        vm.prank(owner);
        hub.setMintLimit(address(tsla), 100e8, 1e8); // 100 now, +1/s
        _mint(alice, 100e8);
        vm.expectRevert(abi.encodeWithSelector(RateLimit.RateLimited.selector, 0));
        _mint(alice, 1e8);
        vm.warp(vm.getBlockTimestamp() + 10);
        assertEq(hub.mintLimitAvailable(address(tsla)), 10e8);
        _mint(alice, 10e8); // the failed message, re-executed later, lands
        assertEq(tsla.totalSupply(), 110e8);
        vm.warp(vm.getBlockTimestamp() + 1 days);
        assertEq(hub.mintLimitAvailable(address(tsla)), 100e8, "never above capacity");
    }

    function test_loosening_waits_two_days_tightening_is_instant() public {
        vm.startPrank(owner);
        hub.setMintLimit(address(tsla), 100e8, 1e8);
        hub.setMintLimit(address(tsla), 1_000_000e8, 1_000e8); // a stolen owner key tries to open it
        vm.stopPrank();
        (uint128 cap,,,,,,,) = hub.mintLimit(address(tsla));
        assertEq(cap, 100e8, "not yet");
        vm.expectRevert(abi.encodeWithSelector(RateLimit.NotYet.selector, uint64(vm.getBlockTimestamp() + 2 days)));
        hub.applyMintLimit(address(tsla));
        // the guardian sees it and clamps down, which also drops the queued loosening
        vm.prank(guardian);
        hub.tightenMintLimit(address(tsla), 0, 0);
        vm.warp(vm.getBlockTimestamp() + 3 days);
        vm.expectRevert(RateLimit.NoPendingLimit.selector);
        hub.applyMintLimit(address(tsla));
        vm.expectRevert(abi.encodeWithSelector(RateLimit.RateLimited.selector, 0));
        _mint(alice, 1);
        // the guardian can't loosen
        vm.prank(guardian);
        vm.expectRevert(RateLimit.NotTighter.selector);
        hub.tightenMintLimit(address(tsla), 1, 0);
        vm.prank(guardian);
        vm.expectRevert(MirrorHubBase.OnlyOwner.selector);
        hub.setMintLimit(address(tsla), 1e8, 1);
    }

    function test_a_queued_loosening_applies_after_the_delay() public {
        vm.startPrank(owner);
        hub.setMintLimit(address(tsla), 100e8, 1e8);
        hub.setMintLimit(address(tsla), 500e8, 2e8);
        vm.stopPrank();
        vm.warp(vm.getBlockTimestamp() + 2 days);
        hub.applyMintLimit(address(tsla)); // anyone
        (uint128 cap, , uint96 rate,,,,,) = hub.mintLimit(address(tsla));
        assertEq(cap, 500e8);
        assertEq(rate, 2e8);
    }

    // ---------------------------------------------------------------- oracle

    function test_oracle_bounds_a_stolen_reporter_key() public {
        _push(400e8);
        vm.warp(vm.getBlockTimestamp() + 1);
        _push(450e8); // +12.5%: inside the 15% window
        vm.warp(vm.getBlockTimestamp() + 1);
        address[] memory t = new address[](1);
        uint128[] memory ps = new uint128[](1);
        uint64[] memory ts = new uint64[](1);
        (t[0], ps[0], ts[0]) = (address(tsla), 470e8, uint64(vm.getBlockTimestamp())); // +17.5% from anchor
        vm.prank(reporter);
        vm.expectEmit(address(oracle));
        emit MirrorOracle.PushSkipped(address(tsla), 470e8, 5);
        oracle.push(t, ps, ts); // skipped, not reverted
        // not from the future (skipped), not older than the one in force (ignored, no rollback)
        ts[0] = uint64(vm.getBlockTimestamp() + 1);
        vm.prank(reporter);
        oracle.push(t, ps, ts);
        (ps[0], ts[0]) = (300e8, uint64(vm.getBlockTimestamp() - 5));
        vm.prank(reporter);
        oracle.push(t, ps, ts);
        (uint256 p,,) = oracle.priceOf(address(tsla));
        assertEq(p, 450e8);
        // a real gap: the guardian confirms and re-anchors
        vm.prank(guardian);
        oracle.confirmPrice(address(tsla), 470e8, uint64(vm.getBlockTimestamp()));
        (p,,) = oracle.priceOf(address(tsla));
        assertEq(p, 470e8);
        // strangers can't push; the guardian can revoke the reporter
        vm.prank(alice);
        vm.expectRevert(MirrorOracle.OnlyReporter.selector);
        oracle.push(t, ps, ts);
        vm.prank(guardian);
        oracle.revokeReporter(reporter);
        vm.warp(vm.getBlockTimestamp() + 1);
        ts[0] = uint64(vm.getBlockTimestamp());
        ps[0] = 470e8;
        vm.prank(reporter);
        vm.expectRevert(MirrorOracle.OnlyReporter.selector);
        oracle.push(t, ps, ts);
    }

    function test_feed_reads_like_chainlink_and_refuses_stale_or_frozen() public {
        _push(400e8);
        MirrorPriceFeed feed = MirrorPriceFeed(oracle.feedOf(address(tsla)));
        assertEq(feed.decimals(), 8);
        (, int256 answer,, uint256 updatedAt,) = feed.latestRoundData();
        assertEq(answer, 400e8);
        assertEq(updatedAt, vm.getBlockTimestamp());
        vm.prank(guardian);
        oracle.setFrozen(address(tsla), true);
        vm.expectRevert(MirrorPriceFeed.StalePrice.selector);
        feed.latestRoundData();
        vm.prank(guardian);
        oracle.setFrozen(address(tsla), false);
        vm.warp(vm.getBlockTimestamp() + 1 hours + 1);
        vm.expectRevert(MirrorPriceFeed.StalePrice.selector);
        feed.latestAnswer();
    }

    // ---------------------------------------------------------------- desk

    function _deskReady() internal {
        vm.startPrank(owner);
        hub.setMintLimit(address(tsla), 1_000e8, 1e8);
        desk.setTokenLimit(one(address(tsla)), 1_000e6, 0.01e6); // $1,000 at once, +$864/day
        desk.setDeskLimit(10_000e6, 0.1e6);
        vm.stopPrank();
        _mint(address(desk), 100e8);
        usdc.mint(alice, 100_000e6);
        vm.startPrank(alice);
        desk.attest();
        usdc.approve(address(desk), type(uint256).max);
        vm.stopPrank();
        _push(400e8);
    }

    function _fill(uint256 m, uint256 u, uint256 nonce) internal {
        _fill(m, u, nonce, "");
    }

    /// Fill, expecting `err` when it's non-empty (signed first, so the expectation hits the fill).
    function _fill(uint256 m, uint256 u, uint256 nonce, bytes memory err) internal {
        MirrorDesk.Quote memory q = MirrorDesk.Quote(alice, address(tsla), true, m, u, 30, vm.getBlockTimestamp() + 60, nonce);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerKey, desk.quoteHash(q));
        vm.prank(alice);
        if (err.length > 0) vm.expectRevert(err);
        desk.fill(q, abi.encodePacked(r, s, v));
    }

    function test_stolen_quote_key_cant_sell_below_the_band() public {
        _deskReady();
        // 1 UniTSLA for $1: the oracle says $400
        _fill(1e8, 1e6, 1, abi.encodeWithSelector(MirrorDesk.OffPrice.selector, 1e6, 400e6));
        // 3.1% off: still refused; 2.9% off: fills
        _fill(1e8, 387.6e6, 2, abi.encodeWithSelector(MirrorDesk.OffPrice.selector, 387.6e6, 400e6));
        _fill(1e8, 388.4e6, 3);
        assertEq(tsla.balanceOf(alice), 1e8);
    }

    function test_desk_refuses_without_a_fresh_price() public {
        _deskReady();
        vm.warp(vm.getBlockTimestamp() + 1 hours + 1);
        _fill(1e8, 400e6, 1, abi.encodeWithSelector(MirrorDesk.NoPrice.selector));
        _push(400e8);
        vm.prank(guardian);
        oracle.setFrozen(address(tsla), true);
        _fill(1e8, 400e6, 2, abi.encodeWithSelector(MirrorDesk.NoPrice.selector));
    }

    function test_desk_volume_is_rate_limited() public {
        _deskReady();
        _fill(2e8, 800e6, 1);
        assertEq(desk.tradable(address(tsla)), 200e6);
        _fill(1e8, 400e6, 2, abi.encodeWithSelector(RateLimit.RateLimited.selector, 200e6));
        vm.warp(vm.getBlockTimestamp() + 20_000); // +$200
        _push(400e8);
        _fill(1e8, 400e6, 3);
        // an unlisted-in-limits mirror can't trade at all (fail closed)
        assertEq(desk.tradable(address(0xdead)), 0);
    }

    function test_desk_band_and_limits_are_owner_only_and_bounded() public {
        vm.prank(alice);
        vm.expectRevert(MirrorDesk.OnlyOwner.selector);
        desk.setTokenLimit(one(address(tsla)), 1, 1);
        vm.prank(owner);
        vm.expectRevert(MirrorDesk.BadBand.selector);
        desk.setOracle(address(oracle), 1001);
    }
}
