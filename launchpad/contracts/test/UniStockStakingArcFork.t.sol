// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {UniStockStaking} from "../src/mirror/UniStockStaking.sol";
import {StakeTok} from "./UniStockStaking.t.sol";

/// The staking pool against the LIVE Uni tokens on Arc mainnet (their transfers ask hub v5's transfersAllowed) and
/// a stand-in for Arc's USDC (its native-coin precompile 0x1800…01 does not run in Foundry; etched like ArcAtomicLaunch). ARC_RPC_URL overrides the public endpoint.
contract UniStockStakingArcForkTest is Test {
    IERC20 constant USDC = IERC20(0x3600000000000000000000000000000000000000);
    IERC20 constant TSLA = IERC20(0x19927097ae160a8689604d847f8316fA5778Cd5D);
    IERC20 constant NVDA = IERC20(0x44ef034b62BBeC05A0f605CE16ED654439dDd42d);
    address constant OWNER = 0xa6274c9b22C127143B201294EDdc51C344444444;
    address constant GUARDIAN = 0x9b5353970960A6092A5654CAb52502E30a1a1F80;
    uint256 constant D = 1 days;

    function test_fork_stakeEarnWithdrawRealUniTokens() public {
        vm.createSelectFork(vm.envOr("ARC_RPC_URL", string("https://arc.drpc.org")));
        vm.etch(address(USDC), address(new StakeTok("USDC", 6)).code);
        UniStockStaking s = new UniStockStaking(USDC, OWNER, GUARDIAN, [30 * D, 90 * D, 365 * D], [uint256(10_000), 15_000, 25_000]);
        address[] memory ts = new address[](2);
        (ts[0], ts[1]) = (address(TSLA), address(NVDA));
        vm.prank(OWNER);
        s.listTokens(ts);

        address alice = makeAddr("alice");
        deal(address(TSLA), alice, 2e18);
        vm.startPrank(alice);
        TSLA.approve(address(s), type(uint256).max);
        uint256 id = s.stake(address(TSLA), 2e18, 1);
        vm.stopPrank();
        assertEq(TSLA.balanceOf(address(s)), 2e18);

        // the owner tops up 90 USDC over 90 days
        StakeTok(address(USDC)).mint(OWNER, 90e6);
        vm.startPrank(OWNER);
        USDC.approve(address(s), 90e6);
        s.notifyReward(address(TSLA), 90e6, 90 * D);
        vm.stopPrank();
        assertEq(s.usdcOwed(), 90e6);

        vm.warp(block.timestamp + 90 * D);
        vm.prank(alice);
        s.withdraw(id, true);
        assertEq(TSLA.balanceOf(alice), 2e18);
        assertApproxEqAbs(USDC.balanceOf(alice), 90e6, 1);
        assertLe(s.usdcOwed(), 1);
    }
}
