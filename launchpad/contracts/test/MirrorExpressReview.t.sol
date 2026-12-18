// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {MirrorVaultEvm} from "../src/mirror/MirrorVaultEvm.sol";
import {MirrorRelay} from "../src/mirror/MirrorRelay.sol";
import {MirrorHubEvm} from "../src/mirror/MirrorHubEvm.sol";
import {MirrorToken} from "../src/mirror/MirrorToken.sol";
import {MirrorDesk} from "../src/mirror/MirrorDesk.sol";
import {MirrorOracle} from "../src/mirror/MirrorOracle.sol";
import {MirrorExpress} from "../src/mirror/MirrorExpress.sol";
import {ChainRouter, StockToken, one} from "./MirrorEvm.t.sol";
import {Usdc6} from "./MirrorExpress.t.sol";

/// Review A (2026-10-29) repros for MirrorExpress, kept as regression tests (they failed on the first draft).
contract MirrorExpressReviewTest is Test {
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
    MirrorOracle oracle;
    MirrorDesk desk;
    MirrorExpress ex;
    Usdc6 usdc;
    address owner = makeAddr("owner");
    address op = makeAddr("operator");
    address home = makeAddr("operatorOnRobinhood");
    address fees = makeAddr("fees");
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");

    function setUp() public {
        rhRouter = new ChainRouter();
        baseRouter = new ChainRouter();
        arcRouter = new ChainRouter();
        vault = new MirrorVaultEvm(address(rhRouter), BASE, owner);
        relay = new MirrorRelay(address(baseRouter), RH, ARC, owner);
        hub = new MirrorHubEvm(address(arcRouter), BASE, owner, owner);
        aapl = new StockToken();
        usdc = new Usdc6();
        oracle = new MirrorOracle(owner, owner, owner);
        address[] memory hubs = new address[](1);
        hubs[0] = address(hub);
        vm.startPrank(owner);
        vault.wireRelay(address(relay));
        relay.wire(address(vault), address(hub));
        hub.wireRelay(address(relay));
        vault.listToken(address(aapl), 0.01e18);
        uni = MirrorToken(hub.listStock("Uni Apple", "UniAAPL", 18, address(aapl)));
        hub.setMintLimit(address(uni), 1_000e18, 1e18);
        vault.setReleaseLimit(address(aapl), 1_000e18, 1e18);
        oracle.configure(one(address(uni)), 1 hours);
        oracle.confirmPrice(address(uni), 200e8, uint64(block.timestamp));
        desk = new MirrorDesk(address(usdc), hubs, owner, owner, owner, 30, address(oracle));
        ex = new MirrorExpress(address(usdc), address(oracle), address(desk), owner, op, home, fees, 30, 10_000e6);
        ex.list(one(address(uni)), true);
        ex.setOperatorLimit(5_000e6, 1e6); // $5,000/day: the stated bound on a stolen operator key
        vm.stopPrank();
        vm.deal(op, 1 ether);
        for (uint256 i; i < 2; i++) {
            address u = i == 0 ? alice : bob;
            usdc.mint(u, 10_000e6);
            vm.startPrank(u);
            desk.attest();
            usdc.approve(address(ex), type(uint256).max);
            uni.approve(address(ex), type(uint256).max);
            vm.stopPrank();
        }
    }

    /// F1: redeem() values the move at valueOf(), which returns 0 for a mirror with no oracle price
    ///     (and ignores `fresh`), and never checks listedToken. A stolen operator key redeems any
    ///     amount of an unpriced mirror's free stock to homeDest while consuming 0 of the limit.
    function test_F1_redeem_of_unpriced_mirror_bypasses_operator_limit() public {
        StockToken msft = new StockToken();
        vm.startPrank(owner);
        MirrorToken uni2 = MirrorToken(hub.listStock("Uni Msft", "UniMSFT", 18, address(msft)));
        vm.stopPrank();
        // 500 shares (~$200k real value) of a new listing land in the express before its first
        // oracle price is confirmed (operator pre-stocking, or any deposit to the express)
        vm.prank(address(hub));
        uni2.mint(address(ex), 500e18);
        uint256 limitBefore = ex.operatorLimitAvailable();
        vm.prank(op);
        try ex.redeem{value: 0.01 ether}(address(uni2), 500e18) {} catch {}
        // the limit must bound it: either refused, or charged
        assertTrue(
            uni2.balanceOf(address(ex)) == 500e18 || ex.operatorLimitAvailable() < limitBefore,
            "500 shares left via redeem and the operator limit was not touched"
        );
    }

    /// F1b: same root cause with a priced mirror: valueOf() rounds DOWN, so a redeem under one USDC
    ///      raw consumes 0 limit (no minimum when the hub's minRedeem is unset).
    function test_F1b_redeem_dust_consumes_zero_limit() public {
        vm.prank(address(hub));
        uni.mint(address(ex), 1e18);
        uint256 limitBefore = ex.operatorLimitAvailable();
        vm.prank(op);
        ex.redeem{value: 0.01 ether}(address(uni), 4e9); // $0.0000008
        assertLt(ex.operatorLimitAvailable(), limitBefore, "a redeem moved value but charged 0 limit");
    }

    /// F2: the constructor doesn't apply setConfig's feeRecipient != 0 check. Queued orders are
    ///     accepted (no fee is paid at placement), but every settle reverts paying the fee to 0x0.
    function test_F2_constructor_refuses_a_zero_fee_wallet() public {
        vm.expectRevert(MirrorExpress.BadParams.selector);
        new MirrorExpress(address(usdc), address(oracle), address(desk), owner, op, home, address(0), 30, 10_000e6);
    }
}
