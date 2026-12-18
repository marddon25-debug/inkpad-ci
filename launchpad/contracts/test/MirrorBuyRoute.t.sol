// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MirrorVaultEvm} from "../src/mirror/MirrorVaultEvm.sol";
import {MirrorRelay} from "../src/mirror/MirrorRelay.sol";
import {MirrorHubEvm} from "../src/mirror/MirrorHubEvm.sol";
import {MirrorHubBase} from "../src/mirror/MirrorHubBase.sol";
import {MirrorToken} from "../src/mirror/MirrorToken.sol";
import {MirrorBuyRouter} from "../src/mirror/MirrorBuyRouter.sol";
import {MirrorCourier} from "../src/mirror/MirrorCourier.sol";
import {ChainRouter, StockToken} from "./MirrorEvm.t.sol";
import {Usdc6} from "./MirrorExpress.t.sol";
import {OneKey} from "./QuorumKit.sol";

/// Stands in for KyberSwap: pulls USDG from the caller at a fixed rate and pays the stock (or ETH).
contract FakeAggregator {
    IERC20 public immutable usdg;
    constructor(address u) { usdg = IERC20(u); }
    receive() external payable {}
    /// usdgIn raw 6 dp -> `out` of `token` (address(0) = ETH) to `to`
    function swap(uint256 usdgIn, address token, uint256 out, address to) external {
        usdg.transferFrom(msg.sender, address(this), usdgIn);
        if (token == address(0)) payable(to).transfer(out);
        else IERC20(token).transfer(to, out);
    }
    /// takes more USDG than the router allowed for this leg
    function greedy(uint256 usdgIn) external {
        usdg.transferFrom(msg.sender, address(this), usdgIn);
    }
}

/// The on-demand buy route: Relay delivers USDG on Robinhood and calls MirrorBuyRouter.buyAndLock, which buys the
/// real stock and locks it in the vault for the Arc courier; the courier fast-mints it and hands it to the buyer.
contract MirrorBuyRouteTest is Test {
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
    FakeAggregator agg;
    MirrorBuyRouter router;
    MirrorCourier courier;
    address owner = makeAddr("owner");
    address fees = makeAddr("fees");
    address relayer = makeAddr("relaySolverMulticaller");
    address alice = makeAddr("alice");
    address ref = makeAddr("ref");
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
        vm.startPrank(owner);
        vault.wireRelay(address(relay));
        relay.wire(address(vault), address(hub));
        hub.wireRelay(address(relay));
        vault.listToken(address(tsla), 0.01e18);
        uni = MirrorToken(hub.listStock("Uni Tesla", "UniTSLA", 18, address(tsla)));
        hub.setMintLimit(address(uni), 1_000e18, 1e18);
        hub.setFastSigner(address(new OneKey(vm.addr(signerKey))));
        hub.setFastCap(address(uni), 5e18);
        hub.setFastFee(40, fees);
        vm.stopPrank();
        vm.deal(address(relay), 1 ether);
        agg = new FakeAggregator(address(usdg));
        tsla.mint(address(agg), 100e18);
        vm.deal(address(agg), 10 ether);
        courier = new MirrorCourier(address(hub), hub.fastSigner(), owner); // the same one-key test quorum
        router = new MirrorBuyRouter(address(usdg), address(agg), address(vault), address(courier), owner);
        usdg.mint(relayer, 10_000e6);
    }

    /// What Relay's solver does on Robinhood: approve the router, call buyAndLock (one destination tx).
    function _route(uint256 usdgIn, uint256 stockOut, uint256 minStock) internal returns (uint64 id) {
        bytes memory s = abi.encodeCall(FakeAggregator.swap, (usdgIn - 1e6, address(tsla), stockOut, address(router)));
        bytes memory e = abi.encodeCall(FakeAggregator.swap, (1e6, address(0), 0.002 ether, address(router)));
        vm.startPrank(relayer);
        usdg.approve(address(router), usdgIn);
        id = router.buyAndLock(address(tsla), usdgIn, 1e6, s, e, minStock, alice, ref);
        vm.stopPrank();
    }

    function _sigs(uint256 amount, uint64 id, address to) internal view returns (bytes memory c, uint64 deadline, bytes memory h) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerKey, courier.digest(address(uni), amount, id, to, ref));
        c = abi.encodePacked(r, s, v);
        deadline = uint64(block.timestamp + 10 minutes);
        (v, r, s) = vm.sign(signerKey, hub.fastDigest(address(uni), address(courier), amount, id, deadline));
        h = abi.encodePacked(r, s, v);
    }

    function _rescueSig(uint64 id, address to) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerKey, courier.rescueDigest(id, to));
        return abi.encodePacked(r, s, v);
    }

    function _carry() internal {
        ChainRouter.Sent memory a = rhRouter.last();
        baseRouter.deliver(address(relay), RH, address(vault), a.data);
        arcRouter.deliver(address(hub), BASE, address(relay), baseRouter.last().data);
    }

    function test_one_route_buys_locks_and_delivers_1_to_1() public {
        uint64 id = _route(401e6, 1e18, 0.99e18); // $400 of TSLA + $1 for the CCIP fee
        assertEq(tsla.balanceOf(address(vault)), 1e18); // real TSLA locked
        assertEq(usdg.balanceOf(address(router)), 0);
        (bytes memory c, uint64 dl, bytes memory h) = _sigs(1e18, id, alice);
        courier.deliver(address(uni), 1e18, id, alice, ref, c, dl, h); // UniPad's relayer, any address
        assertEq(uni.balanceOf(alice), 0.996e18); // 1 UniTSLA less the 0.40% instant fee
        assertEq(uni.balanceOf(fees) + uni.balanceOf(ref), 0.004e18);
        assertEq(uni.balanceOf(ref), 0.0008e18); // 20% of the fee to the referrer
        // CCIP confirms later: no second mint, supply == locked
        _carry();
        assertEq(uni.totalSupply(), tsla.balanceOf(address(vault)));
        vm.expectRevert(MirrorCourier.AlreadyDelivered.selector);
        courier.deliver(address(uni), 1e18, id, alice, ref, c, dl, h);
    }

    function test_past_the_fast_cap_the_ccip_mint_is_delivered_by_the_same_voucher() public {
        uint64 id = _route(2_401e6, 6e18, 5.9e18); // 6 shares > the 5-share fast cap
        (bytes memory c, uint64 dl, bytes memory h) = _sigs(6e18, id, alice);
        vm.expectRevert();
        courier.deliver(address(uni), 6e18, id, alice, ref, c, dl, h);
        vm.expectRevert(MirrorCourier.NotLanded.selector);
        courier.deliver(address(uni), 6e18, id, alice, ref, c, dl, "");
        _carry();
        courier.deliver(address(uni), 6e18, id, alice, ref, c, dl, "");
        assertEq(uni.balanceOf(alice), 6e18);
    }

    function test_a_voucher_only_pays_who_it_names() public {
        uint64 id = _route(401e6, 1e18, 0.99e18);
        (bytes memory c, uint64 dl, bytes memory h) = _sigs(1e18, id, alice);
        address mallory = makeAddr("mallory");
        vm.expectRevert(MirrorCourier.BadVoucher.selector);
        courier.deliver(address(uni), 1e18, id, mallory, ref, c, dl, h);
        vm.expectRevert(MirrorCourier.BadVoucher.selector);
        courier.deliver(address(uni), 2e18, id, alice, ref, c, dl, h);
        vm.expectRevert(MirrorCourier.BadVoucher.selector);
        courier.deliver(address(uni), 1e18, id, alice, mallory, c, dl, h); // can't swap in a referrer either
        // a voucher signed by anyone else
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(0xBAD, courier.digest(address(uni), 1e18, id, mallory, ref));
        vm.expectRevert(MirrorCourier.BadVoucher.selector);
        courier.deliver(address(uni), 1e18, id, mallory, ref, abi.encodePacked(r, s, v), dl, h);
    }

    function test_too_little_stock_reverts_the_whole_route_so_the_bridge_refunds() public {
        uint256 bal = usdg.balanceOf(relayer);
        bytes memory s = abi.encodeCall(FakeAggregator.swap, (400e6, address(tsla), 0.9e18, address(router)));
        bytes memory e = abi.encodeCall(FakeAggregator.swap, (1e6, address(0), 0.002 ether, address(router)));
        vm.startPrank(relayer);
        usdg.approve(address(router), 401e6);
        vm.expectRevert(abi.encodeWithSelector(MirrorBuyRouter.Slippage.selector, 0.9e18, 0.99e18));
        router.buyAndLock(address(tsla), 401e6, 1e6, s, e, 0.99e18, alice, ref);
        vm.stopPrank();
        assertEq(usdg.balanceOf(relayer), bal);
        assertEq(tsla.balanceOf(address(vault)), 0);
    }

    function test_swap_calldata_cant_spend_more_than_the_buy() public {
        usdg.mint(address(router), 500e6); // stray USDG sitting in the router
        bytes memory s = abi.encodeCall(FakeAggregator.greedy, (900e6));
        vm.startPrank(relayer);
        usdg.approve(address(router), 401e6);
        vm.expectRevert(); // allowance is exactly the leg: the greedy pull fails
        router.buyAndLock(address(tsla), 401e6, 1e6, s, "", 1, alice, ref);
        vm.stopPrank();
    }

    function test_owner_only_sweeps_and_signer_off_stops_deliveries() public {
        vm.expectRevert(MirrorBuyRouter.OnlyOwner.selector);
        router.sweep(address(0), alice);
        uint64 id = _route(401e6, 1e18, 0.99e18);
        vm.prank(owner);
        hub.setFastSigner(address(0)); // instant minting off: the fast delivery fails...
        (bytes memory c, uint64 dl, bytes memory h) = _sigs(1e18, id, alice);
        vm.expectRevert(MirrorHubBase.FastOff.selector);
        courier.deliver(address(uni), 1e18, id, alice, ref, c, dl, h);
        // ...but the deposit is never stranded: once CCIP lands, the courier's own quorum still delivers it (audit H-2)
        _carry();
        courier.deliver(address(uni), 1e18, id, alice, ref, c, dl, "");
        assertEq(uni.balanceOf(alice), 1e18);
    }

    // ---- review fixes (2026-10-30)

    function test_a_buy_cant_ride_on_eth_left_by_earlier_buys() public {
        vm.deal(address(router), 1 ether); // leftovers from earlier buys' CCIP refunds
        bytes memory s = abi.encodeCall(FakeAggregator.swap, (400e6, address(tsla), 1e18, address(router)));
        bytes memory e = abi.encodeCall(FakeAggregator.swap, (1e6, address(0), 1, address(router))); // 1 wei of ETH
        vm.startPrank(relayer);
        usdg.approve(address(router), 401e6);
        vm.expectRevert(MirrorBuyRouter.SwapFailed.selector);
        router.buyAndLock(address(tsla), 401e6, 1e6, s, e, 0.99e18, alice, ref);
        vm.expectRevert(MirrorBuyRouter.BadParams.selector);
        router.buyAndLock(address(tsla), 401e6, 0, s, "", 0.99e18, alice, ref); // no fee leg at all
        vm.stopPrank();
    }

    function test_never_your_own_referrer() public {
        bytes memory s = abi.encodeCall(FakeAggregator.swap, (400e6, address(tsla), 1e18, address(router)));
        bytes memory e = abi.encodeCall(FakeAggregator.swap, (1e6, address(0), 0.002 ether, address(router)));
        vm.startPrank(relayer);
        usdg.approve(address(router), 401e6);
        vm.recordLogs();
        uint64 id = router.buyAndLock(address(tsla), 401e6, 1e6, s, e, 0.99e18, alice, alice);
        vm.stopPrank();
        // the router zeroes it; and even a voucher naming alice as her own ref pays her no rebate
        (uint8 v, bytes32 r, bytes32 ss) = vm.sign(signerKey, courier.digest(address(uni), 1e18, id, alice, alice));
        uint64 dl = uint64(block.timestamp + 10 minutes);
        (uint8 v2, bytes32 r2, bytes32 s2) = vm.sign(signerKey, hub.fastDigest(address(uni), address(courier), 1e18, id, dl));
        courier.deliver(address(uni), 1e18, id, alice, alice, abi.encodePacked(r, ss, v), dl, abi.encodePacked(r2, s2, v2));
        assertEq(uni.balanceOf(alice), 0.996e18);
    }

    function test_a_landed_deposit_nobody_routed_is_rescued_after_a_public_delay() public {
        // a direct deposit to the courier (no Routed): nobody can sign who it is for
        vm.deal(alice, 1 ether);
        tsla.mint(alice, 1e18);
        vm.startPrank(alice);
        tsla.approve(address(vault), 1e18);
        vault.deposit{value: 0.002 ether}(address(tsla), 1e18, address(courier));
        vm.stopPrank();
        _carry();
        vm.expectRevert(MirrorCourier.OnlyOwner.selector);
        courier.flagRescue(0);
        vm.prank(owner);
        courier.flagRescue(0);
        bytes memory early = _rescueSig(0, alice);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(MirrorCourier.NotYet.selector, block.timestamp + 7 days));
        courier.rescue(0, address(uni), 1e18, alice, early);
        vm.warp(block.timestamp + 7 days);
        // the owner alone can't pick the recipient: the quorum signs it (audit H-2)
        bytes memory forAlice = _rescueSig(0, alice);
        vm.prank(owner);
        vm.expectRevert(MirrorCourier.BadVoucher.selector);
        courier.rescue(0, address(uni), 1e18, owner, forAlice);
        vm.prank(owner);
        courier.rescue(0, address(uni), 1e18, alice, forAlice);
        assertEq(uni.balanceOf(alice), 1e18);
    }
}
