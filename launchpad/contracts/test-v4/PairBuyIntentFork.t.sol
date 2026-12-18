// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import "forge-std/Test.sol";
import {PairBuyIntent, PairBuyIntentFactory} from "../src/v4/router/PairBuyIntent.sol";

interface IErc20 {
    function balanceOf(address) external view returns (uint256);
}

/// Live Arc mainnet fork (ARC_RPC; skipped when the RPC can't be reached): the real Uni-stock pair launcher, its
/// venue + fee router, UniTSLA and TTEST9. The desk's delivery is a `deal` of UniTSLA to the predicted address.
contract PairBuyIntentForkTest is Test {
    address internal constant LAUNCHER = 0x58d8Bc87215010AB1693C3e96506f133F44190E9;
    address internal constant UNI_TSLA = 0x19927097ae160a8689604d847f8316fA5778Cd5D;
    address internal constant TTEST9 = 0xA5918f3CFc2919A1928725d9F8EB102C786003a2;
    address internal constant USER = address(0xBEEF);
    address internal constant KEEPER = address(0x4EE9);
    PairBuyIntentFactory internal f;
    bool internal live;

    function setUp() public {
        string memory url = vm.envOr("ARC_RPC", string("https://arc.drpc.org"));
        try vm.createSelectFork(url) {
            live = block.chainid == 5042;
        } catch {
            live = false;
        }
        if (!live) return;
        f = new PairBuyIntentFactory(LAUNCHER, KEEPER, 10);
    }

    function _deliver(address to, uint256 amount) internal {
        deal(UNI_TSLA, to, IErc20(UNI_TSLA).balanceOf(to) + amount, true);
    }

    function test_deliveredStockBuysTheTokenForTheUser() public {
        if (!live) return;
        uint256 dl = block.timestamp + 600;
        address addr = f.predict(USER, TTEST9, 1, dl);
        assertEq(addr.code.length, 0);
        _deliver(addr, 0.05 ether);
        address got = f.execute(USER, TTEST9, 1, dl);
        assertEq(got, addr, "deployed at the predicted address");
        assertGt(IErc20(TTEST9).balanceOf(USER), 0, "user holds the token");
        assertEq(IErc20(UNI_TSLA).balanceOf(addr), 0, "no stock left in the intent");
        assertEq(IErc20(TTEST9).balanceOf(addr), 0, "no token left in the intent");
        emit log_named_uint("TTEST9 for 0.05 UniTSLA", IErc20(TTEST9).balanceOf(USER));
    }

    function test_unfillableFloorForwardsTheStock() public {
        if (!live) return;
        uint256 dl = block.timestamp + 600;
        address addr = f.predict(USER, TTEST9, type(uint128).max, dl);
        _deliver(addr, 0.05 ether);
        f.execute(USER, TTEST9, type(uint128).max, dl);
        // the stock went to the user, less the keeper's 0.1% tip
        assertEq(IErc20(UNI_TSLA).balanceOf(USER), 0.05 ether - 0.00005 ether, "the stock went to the user");
        assertEq(IErc20(UNI_TSLA).balanceOf(KEEPER), 0.00005 ether, "the keeper got its tip");
        assertEq(IErc20(TTEST9).balanceOf(USER), 0);
    }

    function test_pastDeadlineForwardsTheStock() public {
        if (!live) return;
        uint256 dl = block.timestamp + 60;
        address addr = f.predict(USER, TTEST9, 1, dl);
        _deliver(addr, 0.05 ether);
        vm.warp(dl + 1);
        f.execute(USER, TTEST9, 1, dl);
        assertEq(IErc20(UNI_TSLA).balanceOf(USER), 0.05 ether - 0.00005 ether);
    }

    function test_aSecondDeliveryToTheSameAddressRunsAgain() public {
        if (!live) return;
        uint256 dl = block.timestamp + 600;
        address addr = f.predict(USER, TTEST9, 1, dl);
        _deliver(addr, 0.02 ether);
        f.execute(USER, TTEST9, 1, dl);
        uint256 first = IErc20(TTEST9).balanceOf(USER);
        _deliver(addr, 0.02 ether);
        vm.prank(address(0xCAFE)); // anyone
        f.execute(USER, TTEST9, 1, dl);
        assertGt(IErc20(TTEST9).balanceOf(USER), first);
        assertEq(IErc20(UNI_TSLA).balanceOf(addr), 0);
    }

    function test_tipIsCappedAndBoundToTheFactory() public {
        if (!live) return;
        vm.expectRevert(bytes("tip"));
        new PairBuyIntentFactory(LAUNCHER, KEEPER, 51);
        // a factory with another keeper/tip predicts a different address: it can't touch this delivery
        PairBuyIntentFactory g = new PairBuyIntentFactory(LAUNCHER, address(0xBAD), 50);
        uint256 dl = block.timestamp + 600;
        assertTrue(g.predict(USER, TTEST9, 1, dl) != f.predict(USER, TTEST9, 1, dl));
    }

    function test_paramsAreBoundToTheAddress() public {
        if (!live) return;
        uint256 dl = block.timestamp + 600;
        address addr = f.predict(USER, TTEST9, 1, dl);
        _deliver(addr, 0.05 ether);
        // someone else's params point somewhere else: the delivered stock is untouched by them
        address other = f.execute(address(0xBAD), TTEST9, 1, dl);
        assertTrue(other != addr);
        assertEq(IErc20(UNI_TSLA).balanceOf(addr), 0.05 ether);
        assertEq(IErc20(TTEST9).balanceOf(address(0xBAD)), 0);
    }
}
