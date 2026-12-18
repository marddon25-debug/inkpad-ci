// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MirrorVaultEvm} from "../src/mirror/MirrorVaultEvm.sol";
import {MirrorRelay} from "../src/mirror/MirrorRelay.sol";
import {MirrorHubEvm} from "../src/mirror/MirrorHubEvm.sol";
import {MirrorToken} from "../src/mirror/MirrorToken.sol";
import {MirrorSellRouter} from "../src/mirror/MirrorSellRouter.sol";
import {ChainRouter, StockToken} from "./MirrorEvm.t.sol";
import {Usdc6} from "./MirrorExpress.t.sol";
import {OneKey} from "./QuorumKit.sol";

/// Stands in for KyberSwap selling: pulls the stock from the caller and pays USDG.
contract FakeSellAggregator {
    function swap(address token, uint256 amountIn, address usdg, uint256 out, address to) external {
        IERC20(token).transferFrom(msg.sender, address(this), amountIn);
        IERC20(usdg).transfer(to, out);
    }
}

/// Stands in for Relay's depository: records the deposit (its solver then pays the seller on Arc).
contract FakeDepository {
    struct D { address depositor; address token; uint256 amount; bytes32 id; }
    D[] public deps;
    function depositErc20(address depositor, address token, uint256 amount, bytes32 id) external {
        IERC20(token).transferFrom(msg.sender, address(this), amount);
        deps.push(D(depositor, token, amount, id));
    }
    function count() external view returns (uint256) { return deps.length; }
}

/// The instant sell route: ONE Arc transaction burns the Uni token (RELEASE to the sell router); the vault's fast
/// release pays the router at once on the signer's voucher, the router sells and deposits to Relay for the seller;
/// the RELEASE confirms it ~40 min later and moves nothing.
contract MirrorSellRouteTest is Test {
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
    Usdc6 usdg;
    FakeSellAggregator agg;
    FakeDepository dep;
    MirrorSellRouter sr;
    address owner = makeAddr("owner");
    address alice = makeAddr("alice");
    bytes32 relayId = keccak256("relay request");
    uint256 signerKey = 0x5157;

    function setUp() public {
        rhRouter = new ChainRouter();
        baseRouter = new ChainRouter();
        arcRouter = new ChainRouter();
        vault = new MirrorVaultEvm(address(rhRouter), BASE, owner);
        relay = new MirrorRelay(address(baseRouter), RH, ARC, owner);
        hub = new MirrorHubEvm(address(arcRouter), BASE, owner, owner);
        tsla = new StockToken();
        usdg = new Usdc6();
        agg = new FakeSellAggregator();
        dep = new FakeDepository();
        sr = new MirrorSellRouter(address(usdg), address(agg), address(vault), address(dep), address(new OneKey(vm.addr(signerKey))), owner, owner, 1_000_000e6);
        vm.startPrank(owner);
        vault.wireRelay(address(relay));
        relay.wire(address(vault), address(hub));
        hub.wireRelay(address(relay));
        vault.listToken(address(tsla), 0.01e18);
        uni = MirrorToken(hub.listStock("Uni Tesla", "UniTSLA", 18, address(tsla)));
        hub.setMintLimit(address(uni), 1_000e18, 1e18);
        vault.setReleaseLimit(address(tsla), 1_000e18, 1e18);
        vault.setFast(address(new OneKey(vm.addr(signerKey))), address(sr));
        vault.setFastCap(address(tsla), 5e18); // first cap: at once
        vm.stopPrank();
        vm.deal(address(relay), 1 ether);
        usdg.mint(address(agg), 100_000e6);
        // alice holds 3 UniTSLA backed by 3 real TSLA in the vault
        tsla.mint(alice, 3e18);
        vm.deal(alice, 1 ether);
        vm.startPrank(alice);
        tsla.approve(address(vault), 3e18);
        vault.deposit{value: 0.002 ether}(address(tsla), 3e18, alice);
        vm.stopPrank();
        _toArc();
    }

    function _toArc() internal {
        ChainRouter.Sent memory a = rhRouter.last();
        baseRouter.deliver(address(relay), RH, address(vault), a.data);
        arcRouter.deliver(address(hub), BASE, address(relay), baseRouter.last().data);
    }

    function _toHome() internal {
        ChainRouter.Sent memory a = arcRouter.last();
        baseRouter.deliver(address(relay), ARC, address(hub), a.data);
        rhRouter.deliver(address(vault), BASE, address(relay), baseRouter.last().data);
    }

    /// The seller's ONE Arc transaction.
    function _burn(uint256 amount) internal returns (uint64 nonce) {
        nonce = hub.releaseNonce();
        vm.prank(alice);
        hub.redeem{value: 0.01 ether}(address(uni), amount, address(sr));
    }

    /// Vouchers for a sale whose swap pays `out` USDG (the swap calldata is part of the sell voucher).
    function _vouchers(uint256 amount, uint64 nonce, uint256 minUsdg, uint256 out) internal view returns (uint64 dl, bytes memory rel, bytes memory sell) {
        dl = uint64(block.timestamp + 10 minutes);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerKey, vault.fastDigest(address(tsla), amount, nonce, dl));
        rel = abi.encodePacked(r, s, v);
        (v, r, s) = vm.sign(signerKey, sr.digest(address(tsla), amount, nonce, alice, minUsdg, relayId, keccak256(_swap(amount, out)), dl));
        sell = abi.encodePacked(r, s, v);
    }

    function _sig(bytes32 d) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerKey, d);
        return abi.encodePacked(r, s, v);
    }

    function _swap(uint256 amount, uint256 out) internal view returns (bytes memory) {
        return abi.encodeCall(FakeSellAggregator.swap, (address(tsla), amount, address(usdg), out, address(sr)));
    }

    function test_burn_on_arc_then_instant_release_sell_and_pay_then_ccip_confirms() public {
        uint64 n = _burn(1e18);
        assertEq(uni.balanceOf(alice), 2e18);
        (uint64 dl, bytes memory rel, bytes memory sell) = _vouchers(1e18, n, 395e6, 400e6);
        sr.sellFast(address(tsla), 1e18, n, dl, rel, _swap(1e18, 400e6), 395e6, relayId, alice, sell); // UniPad's relayer
        (address depositor,, uint256 amt, bytes32 id) = dep.deps(0);
        assertEq(depositor, address(sr));
        assertEq(amt, 395e6); // exactly the signed minimum to the seller's Relay request
        assertEq(id, relayId);
        assertEq(usdg.balanceOf(address(sr)), 5e6); // the surplus is UniPad's
        assertEq(tsla.balanceOf(address(vault)), 2e18);
        assertEq(vault.fastOutstanding(address(tsla)), 1e18);
        // ~40 min later the burn's RELEASE arrives: it confirms, moves nothing
        _toHome();
        assertEq(tsla.balanceOf(address(vault)), 2e18);
        assertEq(vault.fastOutstanding(address(tsla)), 0);
        (,,, bool confirmed) = vault.fastOf(n);
        assertTrue(confirmed);
        // supply on Arc still equals stock locked
        assertEq(uni.totalSupply(), tsla.balanceOf(address(vault)));
    }

    function test_past_the_fast_cap_the_landed_release_sells_on_the_same_terms() public {
        vm.prank(owner);
        vault.setFastCap(address(tsla), 0); // lowering: at once
        uint64 n = _burn(1e18);
        (uint64 dl, bytes memory rel, bytes memory sell) = _vouchers(1e18, n, 395e6, 400e6);
        vm.expectRevert(abi.encodeWithSelector(MirrorVaultEvm.FastCapReached.selector, 0));
        sr.sellFast(address(tsla), 1e18, n, dl, rel, _swap(1e18, 400e6), 395e6, relayId, alice, sell);
        vm.expectRevert(MirrorSellRouter.NotLanded.selector);
        sr.sellLanded(address(tsla), 1e18, n, dl, _swap(1e18, 400e6), 395e6, relayId, alice, sell);
        _toHome();
        assertEq(tsla.balanceOf(address(sr)), 1e18);
        sr.sellLanded(address(tsla), 1e18, n, dl, _swap(1e18, 400e6), 395e6, relayId, alice, sell);
        assertEq(dep.count(), 1);
        // and a fast release for it now is refused (the RELEASE already paid)
        vm.prank(owner);
        vault.setFastCap(address(tsla), 0);
        vm.expectRevert(MirrorSellRouter.AlreadySold.selector);
        sr.sellFast(address(tsla), 1e18, n, dl, rel, _swap(1e18, 400e6), 395e6, relayId, alice, sell);
    }

    function test_vouchers_bind_payee_minimum_request_and_burn() public {
        uint64 n = _burn(1e18);
        (uint64 dl, bytes memory rel, bytes memory sell) = _vouchers(1e18, n, 395e6, 400e6);
        address mallory = makeAddr("mallory");
        vm.expectRevert(MirrorSellRouter.BadVoucher.selector);
        sr.sellFast(address(tsla), 1e18, n, dl, rel, _swap(1e18, 400e6), 395e6, relayId, mallory, sell);
        vm.expectRevert(MirrorSellRouter.BadVoucher.selector);
        sr.sellFast(address(tsla), 1e18, n, dl, rel, _swap(1e18, 400e6), 1e6, relayId, alice, sell);
        vm.expectRevert(MirrorSellRouter.BadVoucher.selector);
        sr.sellFast(address(tsla), 1e18, n, dl, rel, _swap(1e18, 400e6), 395e6, keccak256("other"), alice, sell);
        vm.expectRevert(MirrorSellRouter.BadVoucher.selector);
        sr.sellFast(address(tsla), 2e18, n, dl, rel, _swap(2e18, 800e6), 395e6, relayId, alice, sell);
        // nobody but the sell router can take a fast release, even with a valid voucher
        vm.expectRevert(MirrorVaultEvm.FastOff.selector);
        vault.fastRelease(address(tsla), 1e18, n, dl, rel);
        // review F5: the swap is part of the voucher: nobody runs the sale through another route
        vm.expectRevert(MirrorSellRouter.BadVoucher.selector);
        sr.sellFast(address(tsla), 1e18, n, dl, rel, _swap(1e18, 395e6), 395e6, relayId, alice, sell);
        // a sale under the signed minimum reverts whole
        (uint64 dl2, bytes memory rel2, bytes memory sell2) = _vouchers(1e18, n, 395e6, 390e6);
        vm.expectRevert(abi.encodeWithSelector(MirrorSellRouter.Slippage.selector, 390e6, 395e6));
        sr.sellFast(address(tsla), 1e18, n, dl2, rel2, _swap(1e18, 390e6), 395e6, relayId, alice, sell2);
        sr.sellFast(address(tsla), 1e18, n, dl, rel, _swap(1e18, 400e6), 395e6, relayId, alice, sell);
        vm.expectRevert(MirrorSellRouter.AlreadySold.selector);
        sr.sellFast(address(tsla), 1e18, n, dl, rel, _swap(1e18, 400e6), 395e6, relayId, alice, sell);
    }

    function test_a_stolen_signer_moves_at_most_the_cap_and_the_guardian_switches_it_off() public {
        // no burn at all: a forged release for a nonce that never happened
        (uint64 dl, bytes memory rel, bytes memory sell) = _vouchers(6e18, 77, 1, 1);
        vm.expectRevert(abi.encodeWithSelector(MirrorVaultEvm.FastCapReached.selector, 5e18));
        sr.sellFast(address(tsla), 6e18, 77, dl, rel, _swap(6e18, 1), 1, relayId, alice, sell);
        // raising the cap waits 2 days in public
        vm.prank(owner);
        vault.setFastCap(address(tsla), 50e18);
        assertEq(vault.fastCap(address(tsla)), 5e18);
        vm.expectRevert();
        vault.applyFastCap(address(tsla));
        // the guardian (owner here) switches fast releases off
        vm.prank(owner);
        vault.setFast(address(0), address(sr));
        (dl, rel, sell) = _vouchers(1e18, 78, 1, 1);
        vm.expectRevert(MirrorVaultEvm.FastOff.selector); // the vault refuses the release
        sr.sellFast(address(tsla), 1e18, 78, dl, rel, _swap(1e18, 1), 1, relayId, alice, sell);
    }

    function test_owner_sweeps_only_usdg_and_stock_needs_a_public_delay() public {
        vm.prank(owner);
        vault.setFastCap(address(tsla), 0);
        uint64 n = _burn(1e18);
        _toHome(); // landed at the router, never sold (say the signer is gone)
        assertEq(tsla.balanceOf(address(sr)), 1e18);
        vm.prank(owner);
        sr.flagRescue(n);
        bytes memory forAlice = _sig(sr.rescueDigest(n, alice));
        vm.prank(owner);
        vm.expectRevert();
        sr.rescue(n, address(tsla), 1e18, alice, forAlice);
        vm.warp(block.timestamp + 7 days);
        vm.prank(owner);
        vm.expectRevert(MirrorSellRouter.BadVoucher.selector); // the owner alone can't pick the recipient (audit H-3)
        sr.rescue(n, address(tsla), 1e18, owner, forAlice);
        vm.prank(owner);
        sr.rescue(n, address(tsla), 1e18, alice, forAlice);
        assertEq(tsla.balanceOf(alice), 1e18);
    }

    // ---- review fixes (2026-10-30)

    /// F1/F4: landed stock sells (or is rescued) only for the burn whose RELEASE paid it here, exact token + amount.
    function test_landed_stock_only_sells_for_its_own_burn() public {
        vm.prank(owner);
        vault.setFastCap(address(tsla), 0);
        uint64 bob = _burn(2e18); // lands at the router, waiting to be sold
        _toHome();
        // a burn to alice's own wallet (not the router)
        uint64 other = hub.releaseNonce();
        vm.prank(alice);
        hub.redeem{value: 0.01 ether}(address(uni), 0.5e18, alice);
        _toHome();
        (uint64 dl, , bytes memory sell) = _vouchers(2e18, other, 1, 1);
        vm.expectRevert(MirrorSellRouter.NotLanded.selector);
        sr.sellLanded(address(tsla), 2e18, other, dl, _swap(2e18, 1), 1, relayId, alice, sell);
        vm.prank(owner);
        vm.expectRevert(MirrorSellRouter.NotLanded.selector);
        sr.flagRescue(other);
        // wrong amount for the right burn
        (dl, , sell) = _vouchers(1e18, bob, 1, 1);
        vm.expectRevert(MirrorSellRouter.NotLanded.selector);
        sr.sellLanded(address(tsla), 1e18, bob, dl, _swap(1e18, 1), 1, relayId, alice, sell);
    }

    /// F2: a fast release that doesn't match a burn never blocks that burn's RELEASE.
    function test_a_mismatched_fast_release_never_blocks_the_real_release() public {
        uint64 future = hub.releaseNonce();
        (uint64 dl, bytes memory rel, bytes memory sell) = _vouchers(0.01e18, future, 1, 1);
        sr.sellFast(address(tsla), 0.01e18, future, dl, rel, _swap(0.01e18, 1), 1, relayId, alice, sell);
        // alice's ordinary 1 TSLA redeem to her wallet gets that nonce
        vm.prank(alice);
        hub.redeem{value: 0.01 ether}(address(uni), 1e18, alice);
        _toHome();
        assertEq(tsla.balanceOf(alice), 1e18); // paid; the stray fast release stays unconfirmed against the cap
        assertEq(vault.fastOutstanding(address(tsla)), 0.01e18);
    }

    /// F3: with stock in the vault, a first cap or a router change can't apply at once.
    function test_owner_cant_skip_the_delay_once_stock_is_locked() public {
        StockToken aapl = new StockToken();
        vm.startPrank(owner);
        vault.listToken(address(aapl), 0.01e18);
        vm.stopPrank();
        aapl.mint(address(vault), 100e18); // a donation doesn't count (audit L-2): the first cap still applies at once
        aapl.mint(alice, 1e18);
        vm.startPrank(alice);
        aapl.approve(address(vault), 1e18);
        vault.deposit{value: 0.002 ether}(address(aapl), 1e18, alice); // a real deposit does
        vm.stopPrank();
        vm.prank(owner);
        vault.setFastCap(address(aapl), 100e18);
        assertEq(vault.fastCap(address(aapl)), 0);
        address q = vault.fastSigner();
        vm.prank(owner);
        vault.setFast(q, makeAddr("evilRouter"));
        assertEq(vault.fastTo(), address(sr));
        vm.expectRevert();
        vault.applyFastTo();
        vm.warp(block.timestamp + 2 days);
        vault.applyFastTo();
        assertEq(vault.fastTo(), makeAddr("evilRouter")); // only after 2 days in public
    }

    /// Delta F4: one Relay request pays one sale; a second sale naming the same id is refused.
    function test_a_relay_request_pays_one_sale_only() public {
        uint64 n1 = _burn(1e18);
        (uint64 dl, bytes memory rel, bytes memory sell) = _vouchers(1e18, n1, 395e6, 400e6);
        sr.sellFast(address(tsla), 1e18, n1, dl, rel, _swap(1e18, 400e6), 395e6, relayId, alice, sell);
        uint64 n2 = _burn(1e18);
        (dl, rel, sell) = _vouchers(1e18, n2, 395e6, 400e6);
        vm.expectRevert(MirrorSellRouter.BadVoucher.selector);
        sr.sellFast(address(tsla), 1e18, n2, dl, rel, _swap(1e18, 400e6), 395e6, relayId, alice, sell);
    }
}
