// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {MirrorVaultEvm} from "../src/mirror/MirrorVaultEvm.sol";
import {MirrorRelay} from "../src/mirror/MirrorRelay.sol";
import {MirrorHubEvm} from "../src/mirror/MirrorHubEvm.sol";
import {MirrorHubBase} from "../src/mirror/MirrorHubBase.sol";
import {MirrorToken} from "../src/mirror/MirrorToken.sol";
import {ChainRouter, StockToken} from "./MirrorEvm.t.sol";
import {OneKey} from "./QuorumKit.sol";

/// Hub v2 fast mint on the full Robinhood -> Base -> Arc stack: a real deposit mints at once on the
/// fast signer's voucher, its CCIP MINT confirms it (no second mint), and nothing about the fast path
/// can put more Uni tokens in circulation than real stock locked, beyond the per-mirror fastCap, or
/// unlock real stock that CCIP hasn't confirmed.
contract MirrorFastMintTest is Test {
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
    address owner = makeAddr("owner");
    address guardian = makeAddr("guardian");
    address alice = makeAddr("alice");
    address mallory = makeAddr("mallory");
    uint256 signerKey = 0x5157;
    address signer;

    function setUp() public {
        signer = vm.addr(signerKey);
        rhRouter = new ChainRouter();
        baseRouter = new ChainRouter();
        arcRouter = new ChainRouter();
        vault = new MirrorVaultEvm(address(rhRouter), BASE, owner);
        relay = new MirrorRelay(address(baseRouter), RH, ARC, owner);
        hub = new MirrorHubEvm(address(arcRouter), BASE, owner, guardian);
        aapl = new StockToken();
        vm.startPrank(owner);
        vault.wireRelay(address(relay));
        relay.wire(address(vault), address(hub));
        hub.wireRelay(address(relay));
        vault.listToken(address(aapl), 0.01e18);
        uni = MirrorToken(hub.listStock("Uni Apple", "UniAAPL", 18, address(aapl)));
        hub.setMintLimit(address(uni), 1_000e18, 1e18);
        vault.setReleaseLimit(address(aapl), 1_000e18, 1e18);
        hub.setFastSigner(address(new OneKey(signer)));
        hub.setFastCap(address(uni), 10e18);
        vm.stopPrank();
        vm.deal(address(relay), 1 ether);
        aapl.mint(alice, 100e18);
        vm.deal(alice, 1 ether);
    }

    function _deposit(uint256 amount) internal returns (uint64 id) {
        id = uint64(rhRouter.count()); // the vault numbers deposits 0, 1, 2…
        vm.startPrank(alice);
        aapl.approve(address(vault), amount);
        vault.deposit{value: 0.002 ether}(address(aapl), amount, alice);
        vm.stopPrank();
    }

    function _carry() internal {
        ChainRouter.Sent memory a = rhRouter.last();
        baseRouter.deliver(address(relay), RH, address(vault), a.data);
        arcRouter.deliver(address(hub), BASE, address(relay), baseRouter.last().data);
    }

    function _voucher(uint256 key, address to, uint256 amount, uint64 id) internal view returns (uint64 deadline, bytes memory sig) {
        deadline = uint64(block.timestamp + 10 minutes);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, hub.fastDigest(address(uni), to, amount, id, deadline));
        sig = abi.encodePacked(r, s, v);
    }

    function test_instant_mint_then_ccip_confirms_without_a_second_mint() public {
        uint64 id = _deposit(5e18);
        (uint64 dl, bytes memory sig) = _voucher(signerKey, alice, 5e18, id);
        vm.prank(alice);
        hub.fastMint(address(uni), alice, 5e18, id, dl, sig); // only alice (the recipient) may submit it
        assertEq(uni.balanceOf(alice), 5e18, "instant");
        assertEq(hub.fastOutstanding(address(uni)), 5e18);
        assertEq(hub.redeemable(address(uni)), 0, "not redeemable until CCIP confirms");
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(MirrorHubBase.Unconfirmed.selector, 0));
        hub.redeem{value: 0.01 ether}(address(uni), 1e18, alice);
        // alice can trade it at once (it's a normal token)
        vm.prank(alice);
        uni.transfer(mallory, 1e18);

        _carry(); // ~40 min later: the CCIP MINT for the same deposit
        assertEq(uni.totalSupply(), 5e18, "confirmed, not minted twice");
        assertEq(hub.fastOutstanding(address(uni)), 0);
        assertEq(aapl.balanceOf(address(vault)), uni.totalSupply(), "1:1");
        assertEq(hub.redeemable(address(uni)), 5e18);
        vm.prank(alice);
        hub.redeem{value: 0.01 ether}(address(uni), 4e18, alice);
        assertEq(uni.totalSupply(), 1e18);
    }

    function test_a_deposit_mints_once_whichever_comes_first() public {
        uint64 id = _deposit(2e18);
        (uint64 dl, bytes memory sig) = _voucher(signerKey, alice, 2e18, id);
        vm.prank(alice);
        hub.fastMint(address(uni), alice, 2e18, id, dl, sig);
        vm.expectRevert(MirrorHubBase.FastUsed.selector);
        vm.prank(alice);
        hub.fastMint(address(uni), alice, 2e18, id, dl, sig);
        // CCIP first, voucher after: refused
        uint64 id2 = _deposit(3e18);
        _carry();
        uint256 supply = uni.totalSupply();
        // a re-delivered MINT is refused (audit L-3)
        baseRouter.deliver(address(relay), RH, address(vault), rhRouter.last().data);
        bytes memory again = baseRouter.last().data;
        vm.expectRevert(MirrorHubBase.FastUsed.selector);
        arcRouter.deliver(address(hub), BASE, address(relay), again);
        assertEq(uni.totalSupply(), supply);
        (dl, sig) = _voucher(signerKey, alice, 3e18, id2);
        vm.expectRevert(MirrorHubBase.FastUsed.selector);
        vm.prank(alice);
        hub.fastMint(address(uni), alice, 3e18, id2, dl, sig);
    }

    function test_bad_vouchers_are_refused() public {
        uint64 id = _deposit(1e18);
        (uint64 dl, bytes memory sig) = _voucher(0xBAD, alice, 1e18, id); // not the signer
        vm.expectRevert(MirrorHubBase.BadVoucher.selector);
        vm.prank(alice);
        hub.fastMint(address(uni), alice, 1e18, id, dl, sig);
        (dl, sig) = _voucher(signerKey, alice, 1e18, id);
        vm.expectRevert(MirrorHubBase.BadVoucher.selector);
        vm.prank(mallory);
        hub.fastMint(address(uni), mallory, 1e18, id, dl, sig); // redirected to someone else
        vm.expectRevert(MirrorHubBase.BadVoucher.selector);
        vm.prank(alice);
        hub.fastMint(address(uni), alice, 2e18, id, dl, sig); // more than signed
        vm.warp(dl + 1);
        vm.expectRevert(MirrorHubBase.BadVoucher.selector);
        vm.prank(alice);
        hub.fastMint(address(uni), alice, 1e18, id, dl, sig); // expired
    }

    function test_stolen_signer_is_capped_and_cannot_unlock_real_stock() public {
        // honest deposit, confirmed
        _deposit(20e18);
        _carry();
        assertEq(uni.balanceOf(alice), 20e18);
        // a stolen signer key mints unbacked tokens for deposit ids that don't exist
        (uint64 dl, bytes memory sig) = _voucher(signerKey, mallory, 10e18, 777);
        vm.prank(mallory);
        hub.fastMint(address(uni), mallory, 10e18, 777, dl, sig);
        (dl, sig) = _voucher(signerKey, mallory, 1, 778);
        vm.expectRevert(abi.encodeWithSelector(MirrorHubBase.FastCapReached.selector, 0));
        vm.prank(mallory);
        hub.fastMint(address(uni), mallory, 1, 778, dl, sig); // the cap is the most it can ever mint
        // the vault can never be drained past what CCIP confirmed: total redeemable = 20, vault = 20
        assertEq(hub.redeemable(address(uni)), 20e18);
        assertEq(aapl.balanceOf(address(vault)), 20e18);
        vm.deal(mallory, 1 ether);
        vm.prank(mallory);
        hub.redeem{value: 0.01 ether}(address(uni), 10e18, mallory); // the forged 10 take honest backing...
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(MirrorHubBase.Unconfirmed.selector, 10e18));
        hub.redeem{value: 0.01 ether}(address(uni), 20e18, alice); // ...so the loss is capped at fastCap (10), never more
        // the guardian switches fast minting off at once; only the owner can switch it back on
        vm.prank(guardian);
        hub.setFastSigner(address(0));
        vm.prank(guardian);
        vm.expectRevert(MirrorHubBase.OnlyOwner.selector);
        hub.setFastSigner(signer);
        (dl, sig) = _voucher(signerKey, mallory, 1, 779);
        vm.expectRevert(MirrorHubBase.FastOff.selector);
        vm.prank(mallory);
        hub.fastMint(address(uni), mallory, 1, 779, dl, sig);
    }

    function test_a_forged_voucher_on_a_real_deposit_id_doesnt_block_the_real_mint() public {
        uint64 id = _deposit(4e18);
        (uint64 dl, bytes memory sig) = _voucher(signerKey, mallory, 4e18, id); // stolen key front-runs alice
        vm.prank(mallory);
        hub.fastMint(address(uni), mallory, 4e18, id, dl, sig);
        _carry(); // the real MINT: doesn't match -> alice is minted, mallory's stays unconfirmed
        assertEq(uni.balanceOf(alice), 4e18);
        assertEq(hub.fastOutstanding(address(uni)), 4e18, "still counted against the cap and redemptions");
        assertEq(hub.redeemable(address(uni)), 4e18, "redeemable = the real 4");
    }

    function test_caps_and_signer_are_owner_set_guardian_can_only_lower() public {
        vm.prank(guardian);
        hub.setFastCap(address(uni), 5e18);
        assertEq(hub.fastCap(address(uni)), 5e18);
        vm.prank(guardian);
        vm.expectRevert(MirrorHubBase.OnlyOwner.selector);
        hub.setFastCap(address(uni), 50e18);
        vm.prank(mallory);
        vm.expectRevert(MirrorHubBase.OnlyOwner.selector);
        hub.setFastSigner(mallory);
    }

    function test_voucher_is_bound_to_this_hub() public {
        MirrorHubEvm other = new MirrorHubEvm(address(arcRouter), BASE, owner, guardian);
        assertTrue(other.fastDigest(address(uni), alice, 1e18, 0, 1) != hub.fastDigest(address(uni), alice, 1e18, 0, 1));
    }

    function test_instant_fee_is_paid_in_the_backed_mirror_and_ccip_still_confirms_1to1() public {
        address fees = makeAddr("fees");
        vm.prank(owner);
        hub.setFastFee(40, fees); // 0.40%
        uint64 id = _deposit(5e18);
        (uint64 dl, bytes memory sig) = _voucher(signerKey, alice, 5e18, id);
        vm.prank(alice);
        hub.fastMint(address(uni), alice, 5e18, id, dl, sig);
        assertEq(uni.balanceOf(alice), 4.98e18);
        assertEq(uni.balanceOf(fees), 0.02e18);
        _carry();
        assertEq(uni.totalSupply(), 5e18, "confirmed, nothing extra");
        assertEq(aapl.balanceOf(address(vault)), 5e18);
        vm.prank(owner);
        vm.expectRevert(MirrorHubBase.BadVoucher.selector);
        hub.setFastFee(101, fees);
    }

    /// The server signs this exact digest (web/lib/server/mirrorFast.ts fastInner + EIP-191): pinned
    /// to the same vector as web/scripts/mirror-express.test.mjs, so the two can't drift apart.
    function test_voucher_digest_matches_the_server() public {
        vm.chainId(5042);
        vm.etch(address(0xa1), address(hub).code);
        bytes32 d = MirrorHubEvm(address(0xa1)).fastDigest(address(0xb2), address(0xc3), 5e18, 7, 1793300000);
        assertEq(d, 0x45fbdc9298fc8be70b40ab97a6ce39d82e335cfb5ee0a1a17bb55eb1de1d34a4);
    }

    function test_fast_mint_referrer_gets_20pct_of_the_fee_in_the_mirror() public {
        address fees = makeAddr("fees");
        address refr = makeAddr("ref");
        vm.prank(owner);
        hub.setFastFee(40, fees);
        uint64 id = _deposit(10e18);
        (uint64 dl, bytes memory sig) = _voucher(signerKey, alice, 10e18, id);
        vm.prank(alice);
        hub.fastMintWithRef(address(uni), alice, 10e18, id, dl, sig, refr);
        assertEq(uni.balanceOf(alice), 9.96e18);
        assertEq(uni.balanceOf(refr), 0.008e18);
        assertEq(uni.balanceOf(fees), 0.032e18);
        _carry();
        assertEq(uni.totalSupply(), 10e18, "1:1, confirmed once");
    }

    // review (2026-10-29) repros, kept: a stranger can't spend someone's voucher (fee + referral);
    // an emergency cap cut below what's outstanding refuses with FastCapReached(0), not a panic
    function test_only_the_recipient_can_take_its_instant_mint() public {
        address fees = makeAddr("fees");
        vm.prank(owner);
        hub.setFastFee(100, fees);
        uint64 id = _deposit(10e18);
        (uint64 dl, bytes memory sig) = _voucher(signerKey, alice, 10e18, id);
        vm.prank(mallory);
        vm.expectRevert(MirrorHubBase.BadVoucher.selector);
        hub.fastMintWithRef(address(uni), alice, 10e18, id, dl, sig, mallory);
        assertEq(uni.balanceOf(mallory), 0);
    }

    function test_cap_lowered_below_outstanding_refuses_cleanly() public {
        uint64 id = _deposit(8e18);
        (uint64 dl, bytes memory sig) = _voucher(signerKey, alice, 8e18, id);
        vm.prank(alice);
        hub.fastMint(address(uni), alice, 8e18, id, dl, sig);
        vm.prank(guardian);
        hub.setFastCap(address(uni), 5e18);
        uint64 id2 = _deposit(1e18);
        (dl, sig) = _voucher(signerKey, alice, 1e18, id2);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(MirrorHubBase.FastCapReached.selector, 0));
        hub.fastMint(address(uni), alice, 1e18, id2, dl, sig);
    }

    // ---------------------------------------------------------------- v5: instant sells of unconfirmed fast mints
    address sellRouter = makeAddr("sellRouter");

    function _fastMint(uint256 amount) internal {
        uint64 id = _deposit(amount);
        (uint64 dl, bytes memory sig) = _voucher(signerKey, alice, amount, id);
        vm.prank(alice);
        hub.fastMint(address(uni), alice, amount, id, dl, sig);
    }

    function test_unconfirmed_redeems_only_to_the_sell_router() public {
        vm.prank(owner);
        hub.setSellRouter(sellRouter);
        _fastMint(5e18);
        assertEq(hub.redeemable(address(uni)), 0);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(MirrorHubBase.Unconfirmed.selector, 0));
        hub.redeem{value: 0.01 ether}(address(uni), 1e18, alice); // anywhere else: still waits for CCIP
        vm.prank(alice);
        hub.redeem{value: 0.01 ether}(address(uni), 2e18, sellRouter); // the instant sale: at once
        assertEq(uni.totalSupply(), 3e18);
        // the RELEASE reaches the vault (relayed) and pays the router the real stock
        bytes memory rel = arcRouter.last().data;
        rhRouter.deliver(address(vault), BASE, address(relay), _relayed(rel));
        assertEq(aapl.balanceOf(sellRouter), 2e18, "real stock to the router");
        _carryDeposit(0); // the deposit's CCIP MINT confirms: no second mint, nothing outstanding
        assertEq(uni.totalSupply(), 3e18, "not minted twice");
        assertEq(hub.fastOutstanding(address(uni)), 0);
        assertEq(aapl.balanceOf(address(vault)), uni.totalSupply(), "1:1 after the sale");
    }

    function test_sell_router_is_set_once_by_the_owner_and_the_guardian_switches_it_off_for_good() public {
        vm.prank(mallory);
        vm.expectRevert(MirrorHubBase.RouterSet.selector);
        hub.setSellRouter(sellRouter);
        vm.prank(owner);
        hub.setSellRouter(sellRouter);
        vm.prank(owner);
        vm.expectRevert(MirrorHubBase.RouterSet.selector);
        hub.setSellRouter(mallory); // never re-pointed
        vm.prank(mallory);
        vm.expectRevert(MirrorHubBase.RouterSet.selector);
        hub.setSellRouter(address(0)); // only the guardian or owner switches it off
        vm.prank(guardian);
        hub.setSellRouter(address(0));
        assertEq(hub.sellRouter(), address(0));
        vm.prank(owner);
        vm.expectRevert(MirrorHubBase.RouterSet.selector);
        hub.setSellRouter(sellRouter); // off for good
        _fastMint(5e18);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(MirrorHubBase.Unconfirmed.selector, 0));
        hub.redeem{value: 0.01 ether}(address(uni), 1e18, sellRouter);
    }

    function test_no_sell_router_keeps_the_v4_rule() public {
        _fastMint(5e18);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(MirrorHubBase.Unconfirmed.selector, 0));
        hub.redeem{value: 0.01 ether}(address(uni), 1e18, address(0x1234));
    }

    /// @dev The hub's RELEASE as the relay forwards it (byte for byte) to the vault.
    function _relayed(bytes memory rel) internal returns (bytes memory) {
        baseRouter.deliver(address(relay), ARC, address(hub), rel);
        return baseRouter.last().data;
    }

    function _carryDeposit(uint256 i) internal {
        (, , bytes memory r, bytes memory data) = rhRouter.sent(i);
        r;
        baseRouter.deliver(address(relay), RH, address(vault), data);
        arcRouter.deliver(address(hub), BASE, address(relay), baseRouter.last().data);
    }
}
