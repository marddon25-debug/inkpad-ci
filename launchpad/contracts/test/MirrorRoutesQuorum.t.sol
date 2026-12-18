// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {MirrorVaultEvm} from "../src/mirror/MirrorVaultEvm.sol";
import {MirrorRelay} from "../src/mirror/MirrorRelay.sol";
import {MirrorHubEvm} from "../src/mirror/MirrorHubEvm.sol";
import {MirrorToken} from "../src/mirror/MirrorToken.sol";
import {MirrorBuyRouter} from "../src/mirror/MirrorBuyRouter.sol";
import {MirrorCourier} from "../src/mirror/MirrorCourier.sol";
import {MirrorSellRouter} from "../src/mirror/MirrorSellRouter.sol";
import {MirrorQuorum} from "../src/mirror/MirrorQuorum.sol";
import {ChainRouter, StockToken} from "./MirrorEvm.t.sol";
import {Usdc6} from "./MirrorExpress.t.sol";
import {FakeAggregator} from "./MirrorBuyRoute.t.sol";
import {FakeSellAggregator, FakeDepository} from "./MirrorSellRoute.t.sol";

/// Both instant routes end to end with the REAL 2-of-2 quorum (app server key + independent cosigner key): each works
/// with both signatures, and NOTHING works with one key alone, whichever one is stolen.
contract MirrorRoutesQuorumTest is Test {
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
    MirrorQuorum qArc;
    MirrorQuorum qRh;
    MirrorBuyRouter buyR;
    MirrorCourier courier;
    MirrorSellRouter sellR;
    FakeAggregator agg;
    FakeSellAggregator sagg;
    FakeDepository dep;
    address owner = makeAddr("owner");
    address alice = makeAddr("alice");
    address solver = makeAddr("relaySolver");
    uint256 kApp = 0xA99;
    uint256 kCo = 0xC05;
    bytes32 rid = keccak256("relay");

    function setUp() public {
        rhRouter = new ChainRouter();
        baseRouter = new ChainRouter();
        arcRouter = new ChainRouter();
        vault = new MirrorVaultEvm(address(rhRouter), BASE, owner);
        relay = new MirrorRelay(address(baseRouter), RH, ARC, owner);
        hub = new MirrorHubEvm(address(arcRouter), BASE, owner, owner);
        tsla = new StockToken();
        usdg = new Usdc6();
        address[] memory s = new address[](2);
        s[0] = vm.addr(kApp);
        s[1] = vm.addr(kCo);
        qArc = new MirrorQuorum(owner, owner, s, 2);
        qRh = new MirrorQuorum(owner, owner, s, 2);
        agg = new FakeAggregator(address(usdg));
        sagg = new FakeSellAggregator();
        dep = new FakeDepository();
        courier = new MirrorCourier(address(hub), address(qArc), owner);
        buyR = new MirrorBuyRouter(address(usdg), address(agg), address(vault), address(courier), owner);
        sellR = new MirrorSellRouter(address(usdg), address(sagg), address(vault), address(dep), address(qRh), owner, owner, 1_000_000e6);
        vm.startPrank(owner);
        uni = MirrorToken(hub.listStock("Uni Tesla", "UniTSLA", 18, address(tsla)));
        hub.setMintLimit(address(uni), 1_000e18, 1e18);
        hub.setFastSigner(address(qArc));
        hub.setFastCap(address(uni), 5e18);
        vault.listToken(address(tsla), 0.01e18);
        vault.setReleaseLimit(address(tsla), 1_000e18, 1e18);
        vault.setFast(address(qRh), address(sellR));
        vault.setFastCap(address(tsla), 5e18);
        // wired last, as the /owner plan does
        vault.wireRelay(address(relay));
        relay.wire(address(vault), address(hub));
        hub.wireRelay(address(relay));
        vm.stopPrank();
        vm.deal(address(relay), 1 ether);
        tsla.mint(address(agg), 100e18);
        vm.deal(address(agg), 10 ether);
        usdg.mint(solver, 10_000e6);
        usdg.mint(address(sagg), 10_000e6);
    }

    function _one(uint256 k, bytes32 d) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(k, d);
        return abi.encodePacked(r, s, v);
    }

    function _two(bytes32 d) internal view returns (bytes memory) {
        return vm.addr(kApp) < vm.addr(kCo) ? bytes.concat(_one(kApp, d), _one(kCo, d)) : bytes.concat(_one(kCo, d), _one(kApp, d));
    }

    function _buy() internal returns (uint64 id) {
        bytes memory sw = abi.encodeCall(FakeAggregator.swap, (400e6, address(tsla), 1e18, address(buyR)));
        bytes memory e = abi.encodeCall(FakeAggregator.swap, (1e6, address(0), 0.002 ether, address(buyR)));
        vm.startPrank(solver);
        usdg.approve(address(buyR), 401e6);
        id = buyR.buyAndLock(address(tsla), 401e6, 1e6, sw, e, 0.99e18, alice, address(0));
        vm.stopPrank();
    }

    function test_buy_needs_both_keys() public {
        uint64 id = _buy();
        uint64 dl = uint64(block.timestamp + 10 minutes);
        bytes32 cd = courier.digest(address(uni), 1e18, id, alice, address(0));
        bytes32 hd = hub.fastDigest(address(uni), address(courier), 1e18, id, dl);
        // either key alone: refused
        vm.expectRevert(MirrorCourier.BadVoucher.selector);
        courier.deliver(address(uni), 1e18, id, alice, address(0), _one(kApp, cd), dl, _two(hd));
        vm.expectRevert(); // the hub refuses a one-key fast-mint voucher
        courier.deliver(address(uni), 1e18, id, alice, address(0), _two(cd), dl, _one(kCo, hd));
        courier.deliver(address(uni), 1e18, id, alice, address(0), _two(cd), dl, _two(hd));
        assertEq(uni.balanceOf(alice), 1e18);
    }

    function test_sell_needs_both_keys() public {
        // alice holds 1 confirmed UniTSLA
        _buy();
        ChainRouter.Sent memory a = rhRouter.last();
        baseRouter.deliver(address(relay), RH, address(vault), a.data);
        arcRouter.deliver(address(hub), BASE, address(relay), baseRouter.last().data);
        vm.prank(alice);
        courier.deliver(address(uni), 1e18, 0, alice, address(0), _two(courier.digest(address(uni), 1e18, 0, alice, address(0))), 0, "");
        vm.deal(alice, 1 ether);
        uint64 n = hub.releaseNonce();
        vm.prank(alice);
        hub.redeem{value: 0.01 ether}(address(uni), 1e18, address(sellR));
        uint64 dl = uint64(block.timestamp + 10 minutes);
        bytes memory sw = abi.encodeCall(FakeSellAggregator.swap, (address(tsla), 1e18, address(usdg), 400e6, address(sellR)));
        bytes32 rd = vault.fastDigest(address(tsla), 1e18, n, dl);
        bytes32 sd = sellR.digest(address(tsla), 1e18, n, alice, 395e6, rid, keccak256(sw), dl);
        vm.expectRevert(MirrorSellRouter.BadVoucher.selector);
        sellR.sellFast(address(tsla), 1e18, n, dl, _two(rd), sw, 395e6, rid, alice, _one(kApp, sd));
        vm.expectRevert(MirrorVaultEvm.BadVoucher.selector);
        sellR.sellFast(address(tsla), 1e18, n, dl, _one(kCo, rd), sw, 395e6, rid, alice, _two(sd));
        sellR.sellFast(address(tsla), 1e18, n, dl, _two(rd), sw, 395e6, rid, alice, _two(sd));
        (, , uint256 amt, bytes32 id) = dep.deps(0);
        assertEq(amt, 395e6);
        assertEq(id, rid);
    }

    function test_a_stolen_owner_key_cant_swap_in_its_own_signer_at_once() public {
        MirrorQuorum fake = new MirrorQuorum(owner, owner, _pair(0xBAD1, 0xBAD2), 2);
        vm.startPrank(owner);
        hub.setFastSigner(address(fake));
        vault.setFast(address(fake), address(sellR));
        vm.stopPrank();
        assertEq(hub.fastSigner(), address(qArc)); // queued, 2 days in public
        assertEq(vault.fastSigner(), address(qRh));
        // and once there is supply, raising the hub's fast cap waits 2 days too
        uint64 id = _buy();
        ChainRouter.Sent memory m = rhRouter.last();
        baseRouter.deliver(address(relay), RH, address(vault), m.data);
        arcRouter.deliver(address(hub), BASE, address(relay), baseRouter.last().data);
        id;
        vm.prank(owner);
        hub.setFastCap(address(uni), 1_000e18);
        assertEq(hub.fastCap(address(uni)), 5e18);
    }

    function _pair(uint256 a, uint256 b) internal pure returns (address[] memory s) {
        s = new address[](2);
        s[0] = vm.addr(a);
        s[1] = vm.addr(b);
    }
}
