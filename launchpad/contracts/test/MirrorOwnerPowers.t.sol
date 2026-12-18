// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {MirrorVaultEvm} from "../src/mirror/MirrorVaultEvm.sol";
import {MirrorRelay} from "../src/mirror/MirrorRelay.sol";
import {MirrorHubEvm} from "../src/mirror/MirrorHubEvm.sol";
import {MirrorHubBase} from "../src/mirror/MirrorHubBase.sol";
import {MirrorToken} from "../src/mirror/MirrorToken.sol";
import {MirrorQuorum} from "../src/mirror/MirrorQuorum.sol";
import {MirrorSellRouter} from "../src/mirror/MirrorSellRouter.sol";
import {ChainRouter, StockToken} from "./MirrorEvm.t.sol";
import {Usdc6} from "./MirrorExpress.t.sol";
import {FakeSellAggregator, FakeDepository} from "./MirrorSellRoute.t.sol";

/// Final audit 2026-10-30: the owner key ALONE can move nothing. The guardian is a separate key that can only narrow
/// and veto; every widening the owner queues waits 2 days in public, and the guardian can cancel it.
contract MirrorOwnerPowersTest is Test {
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
    MirrorToken uni;
    MirrorQuorum q;
    MirrorSellRouter sr;
    Usdc6 usdg;
    address owner = makeAddr("owner");
    address guardian = makeAddr("guardian");
    address alice = makeAddr("alice");

    function setUp() public {
        rhRouter = new ChainRouter();
        baseRouter = new ChainRouter();
        arcRouter = new ChainRouter();
        vault = new MirrorVaultEvm(address(rhRouter), BASE, owner);
        relay = new MirrorRelay(address(baseRouter), RH, ARC, owner);
        hub = new MirrorHubEvm(address(arcRouter), BASE, owner, guardian);
        tsla = new StockToken();
        usdg = new Usdc6();
        address[] memory s = new address[](2);
        s[0] = vm.addr(0xA1);
        s[1] = vm.addr(0xB2);
        q = new MirrorQuorum(owner, guardian, s, 2);
        sr = new MirrorSellRouter(address(usdg), address(new FakeSellAggregator()), address(vault), address(new FakeDepository()), address(q), owner, guardian, 1_000_000e6);
        vm.startPrank(owner);
        uni = MirrorToken(hub.listStock("Uni Tesla", "UniTSLA", 18, address(tsla)));
        hub.setMintLimit(address(uni), 1_000e18, 1e18);
        hub.setFastSigner(address(q));
        hub.setFastCap(address(uni), 5e18);
        vault.setGuardian(guardian); // the first guardian: at once
        vault.listToken(address(tsla), 0.01e18);
        vault.setReleaseLimit(address(tsla), 1_000e18, 1e18);
        vault.setFast(address(q), address(sr));
        vault.setFastCap(address(tsla), 5e18);
        vault.wireRelay(address(relay));
        relay.wire(address(vault), address(hub));
        hub.wireRelay(address(relay));
        vm.stopPrank();
        vm.deal(address(relay), 1 ether);
        tsla.mint(alice, 10e18);
        vm.deal(alice, 1 ether);
        vm.startPrank(alice);
        tsla.approve(address(vault), 10e18);
        vault.deposit{value: 0.002 ether}(address(tsla), 10e18, alice);
        vm.stopPrank();
    }

    /// H-1: the owner can't make itself guardian at once; the guardian vetoes the queued swap and every widening.
    function test_owner_cant_take_the_guardian_role_and_widen_unopposed() public {
        address evilQ = address(new MirrorQuorum(owner, owner, _pair(), 2));
        vm.startPrank(owner);
        hub.setGuardian(owner);
        vault.setGuardian(owner);
        q.setGuardian(owner);
        hub.setFastSigner(evilQ);
        vault.setFast(evilQ, owner); // its own wallet as the sell router
        vault.setFastCap(address(tsla), 1_000e18);
        vm.stopPrank();
        assertEq(hub.guardian(), guardian);
        assertEq(vault.guardian(), guardian);
        assertEq(q.guardian(), guardian);
        assertEq(vault.fastTo(), address(sr));
        // the guardian vetoes everything queued
        vm.startPrank(guardian);
        hub.cancelQueued(address(uni));
        vault.cancelQueued(address(tsla));
        q.cancelPending();
        vm.stopPrank();
        vm.warp(block.timestamp + 3 days);
        vm.expectRevert();
        hub.applyGuardian();
        vm.expectRevert();
        vault.applyGuardian();
        vm.expectRevert();
        vault.applyFastTo();
        vm.expectRevert();
        vault.applyFastCap(address(tsla));
        vm.expectRevert();
        hub.applyFastSigner();
        assertEq(hub.fastSigner(), address(q));
    }

    /// M-1: after any deposit, even a never-set sell router waits 2 days.
    function test_the_first_sell_router_after_deposits_waits() public {
        MirrorVaultEvm v2 = new MirrorVaultEvm(address(rhRouter), BASE, owner);
        vm.startPrank(owner);
        v2.listToken(address(tsla), 0.01e18);
        v2.wireRelay(address(relay));
        v2.setFast(address(q), address(0)); // signer only, no router yet
        vm.stopPrank();
        tsla.mint(alice, 1e18);
        vm.startPrank(alice);
        tsla.approve(address(v2), 1e18);
        v2.deposit{value: 0.002 ether}(address(tsla), 1e18, alice); // a deposit exists now
        vm.stopPrank();
        vm.prank(owner);
        v2.setFast(address(q), makeAddr("firstRouter")); // never set before, but after a deposit: queued
        assertEq(v2.fastTo(), address(0));
        vm.warp(block.timestamp + 2 days);
        v2.applyFastTo();
        assertEq(v2.fastTo(), makeAddr("firstRouter"));
    }

    /// L-1: once a mirror has had supply, raising its hub cap waits, even after supply returns to 0.
    function test_hub_cap_raise_waits_after_the_first_setting() public {
        vm.prank(owner);
        hub.setFastCap(address(uni), 50e18);
        assertEq(hub.fastCap(address(uni)), 5e18);
    }

    /// L-3: the owner can't freeze holders or set a redeem minimum above one whole token.
    function test_owner_cant_freeze_or_block_redemptions() public {
        vm.prank(owner);
        vm.expectRevert(MirrorHubBase.OnlyGuardian.selector);
        hub.setFrozen(alice, true);
        vm.prank(owner);
        vm.expectRevert();
        hub.setMinRedeem(address(uni), 2e18);
    }

    /// L-4: USDG in the sell router (refunds, surpluses) moves only on the 2-of-2 quorum, never the owner alone.
    function test_sell_router_payouts_need_the_quorum() public {
        usdg.mint(address(sr), 100e6);
        bytes32 refId = keccak256("refund #1");
        uint64 dl = uint64(block.timestamp + 10 minutes);
        bytes32 d = sr.payoutDigest(alice, 100e6, refId, dl);
        vm.prank(owner);
        vm.expectRevert(MirrorSellRouter.BadVoucher.selector);
        sr.payout(owner, 100e6, refId, dl, _sig(0xA1, d));
        sr.payout(alice, 100e6, refId, dl, _two(d));
        assertEq(usdg.balanceOf(alice), 100e6);
        vm.expectRevert(MirrorSellRouter.BadVoucher.selector);
        sr.payout(alice, 100e6, refId, dl, _two(d)); // once
    }

    function _pair() internal pure returns (address[] memory s) {
        s = new address[](2);
        s[0] = vm.addr(0xBAD1);
        s[1] = vm.addr(0xBAD2);
    }

    function _sig(uint256 k, bytes32 d) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(k, d);
        return abi.encodePacked(r, s, v);
    }

    function _two(bytes32 d) internal pure returns (bytes memory) {
        return vm.addr(0xA1) < vm.addr(0xB2) ? bytes.concat(_sig(0xA1, d), _sig(0xB2, d)) : bytes.concat(_sig(0xB2, d), _sig(0xA1, d));
    }

    // ---- verification round (2026-10-30)

    /// F1: the owner alone can't raise or redirect the instant fee at once; the guardian vetoes it.
    function test_fee_raise_or_redirect_waits_and_is_vetoable() public {
        vm.prank(owner);
        hub.setFastFee(40, owner); // the first setting: at once
        assertEq(hub.fastFeeBps(), 40);
        vm.prank(owner);
        hub.setFastFee(100, makeAddr("attacker"));
        assertEq(hub.fastFeeBps(), 40);
        assertEq(hub.fastFeeTo(), owner);
        vm.prank(guardian);
        hub.cancelQueued(address(uni));
        vm.warp(block.timestamp + 3 days);
        vm.expectRevert();
        hub.applyFastFee();
        vm.prank(owner);
        hub.setFastFee(10, owner); // lowering to the same recipient: at once
        assertEq(hub.fastFeeBps(), 10);
    }

    /// F2: only the guardian lifts a pause.
    function test_only_the_guardian_unpauses() public {
        vm.prank(guardian);
        hub.setPaused(address(uni), true);
        vm.prank(owner);
        vm.expectRevert(MirrorHubBase.OnlyGuardian.selector);
        hub.setPaused(address(uni), false);
        vm.prank(guardian);
        vault.setReleasesPaused(true);
        vm.prank(owner);
        vm.expectRevert();
        vault.setReleasesPaused(false);
        vm.prank(guardian);
        vault.setReleasesPaused(false);
    }

    /// F3: listing can't set a redeem minimum above one whole token.
    function test_listing_caps_the_redeem_minimum() public {
        MirrorHubEvm.Listing[] memory ls = new MirrorHubEvm.Listing[](1);
        ls[0] = MirrorHubEvm.Listing("Uni X", "UniX", 18, address(new StockToken()), 1e18, 1e15, type(uint256).max);
        vm.prank(owner);
        vm.expectRevert();
        hub.listStocks(ls);
    }

    /// The sell router pays out at most its hourly limit; raising it waits 2 days.
    function test_sell_payouts_are_rate_limited() public {
        MirrorSellRouter lim = new MirrorSellRouter(address(usdg), address(new FakeSellAggregator()), address(vault), address(new FakeDepository()), address(q), owner, guardian, 25_000e6);
        (uint128 cap,,,,,,,) = lim.payoutLimit();
        assertEq(cap, 25_000e6);
        vm.prank(owner);
        lim.setPayoutLimit(1_000_000e6, 1_000e6);
        (cap,,,,,,,) = lim.payoutLimit();
        assertEq(cap, 25_000e6, "a raise waits");
    }

    // ---- delta verification (2026-10-30)

    /// F3: the guardian vetoes a queued payout-limit raise.
    function test_guardian_vetoes_a_payout_limit_raise() public {
        vm.prank(owner);
        sr.setPayoutLimit(type(uint128).max, type(uint96).max);
        vm.prank(guardian);
        sr.cancelPayoutLimitRaise();
        vm.warp(block.timestamp + 3 days);
        vm.expectRevert();
        sr.applyPayoutLimit();
    }

    /// F2: payout() spends the same hourly bound.
    function test_payout_spends_the_limit() public {
        MirrorSellRouter lim = new MirrorSellRouter(address(usdg), address(new FakeSellAggregator()), address(vault), address(new FakeDepository()), address(q), owner, guardian, 100e6);
        usdg.mint(address(lim), 1_000e6);
        uint64 dl = uint64(block.timestamp + 10 minutes);
        bytes32 refId = keccak256("big");
        bytes memory sig = _two(lim.payoutDigest(alice, 500e6, refId, dl));
        vm.expectRevert();
        lim.payout(alice, 500e6, refId, dl, sig);
    }
}
