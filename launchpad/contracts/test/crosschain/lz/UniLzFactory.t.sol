// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {Test} from "forge-std/Test.sol";
import {UniLzFactory} from "../../../src/crosschain/lz/UniLzFactory.sol";
import {UniLzChains} from "../../../src/crosschain/lz/UniLzChains.sol";
import {UniLzRateLimit} from "../../../src/crosschain/lz/UniLzRateLimit.sol";

contract RateLimitHarness is UniLzRateLimit {
    constructor(uint256 l, uint256 w) UniLzRateLimit(l, w) {}

    function out(uint32 eid, uint256 a) external {
        _spendOut(eid, a);
    }

    function inn(uint32 eid, uint256 a) external {
        _spendIn(eid, a);
    }
}

/// Unit tests (no fork): spec rules, the chain table, the rate limiter, determinism. The end-to-end proofs on LayerZero's
/// real contracts are in UniLzFork.t.sol.
contract UniLzFactoryTest is Test {
    UniLzFactory f;
    address creator = address(0xC0);

    function setUp() public {
        f = new UniLzFactory();
    }

    function _spec() internal view returns (UniLzFactory.Spec memory s) {
        uint256[] memory c = new uint256[](3);
        (c[0], c[1], c[2]) = (56, 5042, 8453);
        s = UniLzFactory.Spec(5042, address(0xA11CE), creator, "Uni", "UNI", 0, c, 1_000e18, 1 hours);
    }

    function test_chainTable() public view {
        assertEq(f.chainCount(), 6);
        for (uint256 i; i < 6; ++i) {
            UniLzChains.Chain memory c = f.chainAt(i);
            assertTrue(c.dvnLzLabs != address(0) && c.dvnTwinstake != address(0) && c.dvnLzLabs != c.dvnTwinstake);
            assertTrue(c.endpoint != address(0) && c.sendLib != address(0) && c.receiveLib != address(0) && c.executor != address(0));
            assertGt(c.confirmations, 0);
            for (uint256 j; j < i; ++j) {
                assertTrue(f.chainAt(j).eid != c.eid && f.chainAt(j).chainId != c.chainId);
            }
        }
        // Canary (metadata "canary", per chain) is not a DVN of the route on Arc, Base or BNB Chain
        address[3] memory canary = [0xaCDe1f22EEAb249d3ca6Ba8805C8fEe9f52a16e7, 0x554833698Ae0FB22ECC90B01222903fD62CA4B47, 0xfA9bA83C102283958B997Adc8B44ED3A3CdB5dDa];
        uint256[3] memory idx = [uint256(4), 5, 0];
        for (uint256 i; i < 3; ++i) {
            UniLzChains.Chain memory c = f.chainAt(idx[i]);
            assertTrue(c.dvnLzLabs != canary[i] && c.dvnTwinstake != canary[i]);
        }
    }

    function test_checkSpec_ok() public view {
        f.checkSpec(_spec());
        UniLzFactory.Spec memory n = _spec();
        (n.homeToken, n.supply) = (address(0), 1e27);
        f.checkSpec(n);
    }

    function _bad(UniLzFactory.Spec memory s, string memory why) internal {
        vm.expectRevert(abi.encodeWithSelector(UniLzFactory.BadSpec.selector, why));
        f.checkSpec(s);
    }

    function test_checkSpec_rejects() public {
        UniLzFactory.Spec memory s = _spec();
        s.chains = new uint256[](1);
        s.chains[0] = 5042;
        _bad(s, "chains");
        s = _spec();
        (s.chains[0], s.chains[1]) = (5042, 56);
        _bad(s, "order");
        s = _spec();
        s.chains[2] = 5042;
        _bad(s, "order");
        s = _spec();
        s.homeChainId = 1;
        _bad(s, "home");
        s = _spec();
        s.creator = address(0);
        _bad(s, "creator");
        s = _spec();
        s.window = 59 minutes;
        _bad(s, "window");
        s = _spec();
        s.window = 8 days;
        _bad(s, "window");
        s = _spec();
        s.limit = 0;
        _bad(s, "limit");
        s = _spec();
        s.supply = 1;
        _bad(s, "supply"); // adapter mode takes no supply
        s = _spec();
        s.homeToken = address(0);
        _bad(s, "supply"); // native mode needs one
        s.supply = uint256(type(uint64).max) * 1e12 + 1;
        _bad(s, "supply");
        s = _spec();
        s.name = "";
        _bad(s, "metadata");
        s = _spec();
        s.chains[0] = 1; // Ethereum is not served
        vm.expectRevert(abi.encodeWithSelector(UniLzFactory.NotServed.selector, 1));
        f.checkSpec(s);
    }

    function test_createRefusedOffTable() public {
        vm.prank(creator);
        vm.expectRevert(abi.encodeWithSelector(UniLzFactory.NotServed.selector, block.chainid));
        f.create(_spec());
    }

    function test_addressesDependOnEverySpecField() public view {
        UniLzFactory.Spec memory s = _spec();
        bytes32 a = f.saltOf(s);
        s.creator = address(0xBAD);
        assertTrue(f.saltOf(s) != a, "creator in salt");
        s = _spec();
        s.limit += 1;
        assertTrue(f.saltOf(s) != a, "limit in salt");
        s = _spec();
        assertEq(f.routeAddress(s, 5042), f.adapterOf(a));
        assertEq(f.routeAddress(s, 8453), f.oftOf(a));
        assertEq(f.routeAddress(s, 56), f.oftOf(a));
        s.homeToken = address(0);
        s.supply = 1e27;
        bytes32 b = f.saltOf(s);
        assertEq(f.routeAddress(s, 5042), f.oftOf(b), "native: one address everywhere");
    }

    function test_rateLimit_refill() public {
        RateLimitHarness h = new RateLimitHarness(100e18, 1 hours);
        h.out(1, 100e18);
        vm.expectRevert(abi.encodeWithSelector(UniLzRateLimit.RateLimited.selector, uint32(1), false, 0, 1));
        h.out(1, 1);
        h.out(2, 100e18); // per lane
        vm.warp(block.timestamp + 15 minutes);
        assertEq(h.outboundAvailable(1), 25e18);
        h.out(1, 25e18);
        vm.warp(block.timestamp + 2 hours);
        assertEq(h.outboundAvailable(1), 100e18, "never above the cap");
        // inbound is 2x
        h.inn(1, 200e18);
        vm.expectRevert(abi.encodeWithSelector(UniLzRateLimit.RateLimited.selector, uint32(1), true, 0, 1));
        h.inn(1, 1);
    }

    function testFuzz_rateLimit_neverExceedsCapPerWindow(uint64 a, uint64 b, uint32 dt) public {
        RateLimitHarness h = new RateLimitHarness(1_000e18, 1 hours);
        uint256 x = uint256(a) * 1e6;
        uint256 y = uint256(b) * 1e6;
        if (x > 1_000e18) return;
        h.out(7, x);
        vm.warp(block.timestamp + dt);
        uint256 refill = uint256(dt) * 1_000e18 / 1 hours;
        uint256 room = x > refill ? 1_000e18 - (x - refill) : 1_000e18;
        assertEq(h.outboundAvailable(7), room);
        if (y > room) vm.expectRevert();
        h.out(7, y);
    }

    function test_constructorParamsBounded() public {
        vm.expectRevert(bytes("UniLzRateLimit: params"));
        new RateLimitHarness(0, 1 hours);
        vm.expectRevert(bytes("UniLzRateLimit: params"));
        new RateLimitHarness(1, 0);
    }
}
