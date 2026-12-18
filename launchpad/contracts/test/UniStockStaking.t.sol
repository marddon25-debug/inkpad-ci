// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {UniStockStaking} from "../src/mirror/UniStockStaking.sol";

contract StakeTok is ERC20 {
    uint8 internal immutable d;
    constructor(string memory s, uint8 d_) ERC20(s, s) { d = d_; }
    function decimals() public view override returns (uint8) { return d; }
    function mint(address to, uint256 a) external { _mint(to, a); }
}

/// Takes 1% of every transfer.
contract FeeTok is StakeTok {
    constructor() StakeTok("FEE", 18) {}
    function _update(address from, address to, uint256 v) internal override {
        if (from != address(0) && to != address(0)) {
            uint256 f = v / 100;
            super._update(from, address(0xdead), f);
            v -= f;
        }
        super._update(from, to, v);
    }
}

/// Calls back into the staking contract while being transferred (reentrancy probe).
contract ReenterTok is StakeTok {
    UniStockStaking public s;
    uint256 public target;
    constructor() StakeTok("RE", 18) {}
    function arm(UniStockStaking s_, uint256 id) external { s = s_; target = id; }
    function _update(address from, address to, uint256 v) internal override {
        super._update(from, to, v);
        if (address(s) != address(0) && from == address(s)) {
            UniStockStaking s_ = s;
            s = UniStockStaking(address(0));
            s_.withdraw(target, false); // must revert (nonReentrant), failing the outer transfer
        }
    }
}

contract UniStockStakingTest is Test {
    UniStockStaking s;
    StakeTok usdc;
    StakeTok tsla;
    StakeTok nvda;
    address owner = address(0xA11CE);
    address guardian = address(0x6A2D);
    address alice = address(0xA1);
    address bob = address(0xB0B);
    uint256 constant D = 1 days;

    function setUp() public {
        vm.warp(1_800_000_000);
        usdc = new StakeTok("USDC", 6);
        tsla = new StakeTok("UniTSLA", 18);
        nvda = new StakeTok("UniNVDA", 18);
        s = new UniStockStaking(IERC20(address(usdc)), owner, guardian, [30 * D, 90 * D, 365 * D], [uint256(10_000), 15_000, 25_000]);
        address[] memory ts = new address[](2);
        (ts[0], ts[1]) = (address(tsla), address(nvda));
        vm.prank(owner);
        s.listTokens(ts);
        for (uint256 i; i < 2; i++) {
            address u = i == 0 ? alice : bob;
            tsla.mint(u, 1_000e18);
            nvda.mint(u, 1_000e18);
            vm.startPrank(u);
            tsla.approve(address(s), type(uint256).max);
            nvda.approve(address(s), type(uint256).max);
            vm.stopPrank();
        }
        usdc.mint(owner, 1_000_000e6);
        vm.prank(owner);
        usdc.approve(address(s), type(uint256).max);
    }

    function _stake(address u, StakeTok t, uint256 a, uint8 tier) internal returns (uint256) {
        vm.prank(u);
        return s.stake(address(t), a, tier);
    }

    function _fund(StakeTok t, uint256 a, uint256 dur) internal {
        vm.prank(owner);
        s.notifyReward(address(t), a, dur);
    }

    function _claim(address u, uint256 id) internal {
        uint256[] memory ids = new uint256[](1);
        ids[0] = id;
        vm.prank(u);
        s.claim(ids);
    }

    // ---------------------------------------------------------------- basics

    function test_tiersAndLocks() public {
        uint256 a = _stake(alice, tsla, 100e18, 0);
        uint256 b = _stake(alice, tsla, 100e18, 1);
        uint256 c = _stake(alice, tsla, 100e18, 2);
        (,,,, uint64 st, uint64 ua, uint256 amt, uint256 w,,) = s.positions(a);
        assertEq(ua - st, 30 * D);
        assertEq(amt, 100e18);
        assertEq(w, 100e18);
        (,,,,, ua,, w,,) = s.positions(b);
        assertEq(ua - st, 90 * D);
        assertEq(w, 150e18);
        (,,,,, ua,, w,,) = s.positions(c);
        assertEq(ua - st, 365 * D);
        assertEq(w, 250e18);
        assertEq(s.positionsOf(alice).length, 3);

        vm.expectRevert(UniStockStaking.BadTier.selector);
        _stake(alice, tsla, 1e18, 3);
        vm.expectRevert(UniStockStaking.NotListed.selector);
        vm.prank(alice);
        s.stake(address(usdc), 1e6, 0);
    }

    function test_withdrawOnlyAfterLock() public {
        uint256 id = _stake(alice, tsla, 100e18, 0);
        vm.warp(block.timestamp + 30 * D - 1);
        vm.expectRevert(UniStockStaking.Locked.selector);
        vm.prank(alice);
        s.withdraw(id, true);
        vm.expectRevert(UniStockStaking.NotYours.selector);
        vm.prank(bob);
        s.withdraw(id, true);
        vm.warp(block.timestamp + 1);
        vm.prank(alice);
        s.withdraw(id, true);
        assertEq(tsla.balanceOf(alice), 1_000e18);
        vm.expectRevert(UniStockStaking.NotOpen.selector);
        vm.prank(alice);
        s.withdraw(id, true);
    }

    function test_rewardsSplitByWeight() public {
        uint256 a = _stake(alice, tsla, 100e18, 0); // weight 100
        uint256 b = _stake(bob, tsla, 100e18, 2); // weight 250
        _fund(tsla, 3_500e6, 30 * D);
        vm.warp(block.timestamp + 30 * D);
        assertApproxEqAbs(s.earned(a), 1_000e6, 2);
        assertApproxEqAbs(s.earned(b), 2_500e6, 2);
        _claim(alice, a);
        _claim(bob, b);
        assertApproxEqAbs(usdc.balanceOf(alice), 1_000e6, 2);
        assertApproxEqAbs(usdc.balanceOf(bob), 2_500e6, 2);
        // the stream is over: the contract owes nothing more than dust
        assertLe(s.usdcOwed(), 2);
    }

    function test_streamsArePerToken() public {
        uint256 a = _stake(alice, tsla, 100e18, 0);
        uint256 b = _stake(bob, nvda, 1e18, 0);
        _fund(tsla, 100e6, 10 * D);
        _fund(nvda, 10e6, 10 * D);
        vm.warp(block.timestamp + 10 * D);
        assertApproxEqAbs(s.earned(a), 100e6, 1);
        assertApproxEqAbs(s.earned(b), 10e6, 1);
    }

    function test_lateJoinerEarnsOnlyFromJoin() public {
        uint256 a = _stake(alice, tsla, 100e18, 0);
        _fund(tsla, 1_000e6, 10 * D);
        vm.warp(block.timestamp + 5 * D);
        uint256 b = _stake(bob, tsla, 100e18, 0);
        vm.warp(block.timestamp + 5 * D);
        assertApproxEqAbs(s.earned(a), 750e6, 2);
        assertApproxEqAbs(s.earned(b), 250e6, 2);
    }

    function test_topUpRollsLeftover() public {
        uint256 a = _stake(alice, tsla, 100e18, 2);
        _fund(tsla, 1_000e6, 10 * D);
        vm.warp(block.timestamp + 5 * D);
        _fund(tsla, 500e6, 10 * D); // 500 left + 500 new over 10 days
        vm.warp(block.timestamp + 10 * D);
        assertApproxEqAbs(s.earned(a), 1_500e6, 2);
        assertLe(s.usdcOwed() - s.earned(a), 2);
    }

    function test_onlyOwnerOrFunderTopsUp() public {
        usdc.mint(bob, 10e6);
        vm.prank(bob);
        usdc.approve(address(s), type(uint256).max);
        vm.expectRevert(UniStockStaking.NotFunder.selector);
        vm.prank(bob);
        s.notifyReward(address(tsla), 10e6, 10 * D);
        vm.prank(owner);
        s.setFunder(bob, true);
        vm.prank(bob);
        s.notifyReward(address(tsla), 10e6, 10 * D);
        vm.expectRevert(UniStockStaking.BadDuration.selector);
        _fund(tsla, 1e6, 1 hours);
    }

    function test_withdrawWithoutClaimKeepsRewards() public {
        uint256 id = _stake(alice, tsla, 100e18, 0);
        _fund(tsla, 300e6, 30 * D);
        vm.warp(block.timestamp + 30 * D);
        vm.prank(alice);
        s.withdraw(id, false);
        assertEq(usdc.balanceOf(alice), 0);
        uint256 e = s.earned(id);
        assertApproxEqAbs(e, 300e6, 1);
        vm.warp(block.timestamp + 100 * D); // nothing more accrues to a closed position
        assertEq(s.earned(id), e);
        _claim(alice, id);
        assertEq(usdc.balanceOf(alice), e);
        assertEq(s.earned(id), 0);
    }

    // ---------------------------------------------------------------- pause

    function test_pauseBlocksStakeAndTopUpOnly() public {
        uint256 id = _stake(alice, tsla, 100e18, 0);
        _fund(tsla, 300e6, 30 * D);
        vm.prank(guardian);
        s.pause();
        vm.expectRevert(UniStockStaking.IsPaused.selector);
        _stake(bob, tsla, 1e18, 0);
        vm.expectRevert(UniStockStaking.IsPaused.selector);
        _fund(tsla, 1e6, 10 * D);
        // the guardian can't unpause, rescue, list or release
        vm.startPrank(guardian);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, guardian));
        s.unpause();
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, guardian));
        s.rescue(address(tsla), guardian, 1);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, guardian));
        s.release(id);
        vm.stopPrank();
        // streams keep paying, claims and post-lock withdrawals keep working while paused
        vm.warp(block.timestamp + 15 * D);
        _claim(alice, id);
        assertApproxEqAbs(usdc.balanceOf(alice), 150e6, 1);
        vm.warp(block.timestamp + 15 * D);
        vm.prank(alice);
        s.withdraw(id, true);
        assertEq(tsla.balanceOf(alice), 1_000e18);
        assertApproxEqAbs(usdc.balanceOf(alice), 300e6, 2);
        vm.prank(owner);
        s.unpause();
        _stake(bob, tsla, 1e18, 0);
    }

    function test_onlyGuardianOrOwnerPauses() public {
        vm.expectRevert(UniStockStaking.NotGuardian.selector);
        vm.prank(alice);
        s.pause();
        vm.prank(owner);
        s.pause();
        assertTrue(s.paused());
    }

    function test_closedTokenStillWithdraws() public {
        uint256 id = _stake(alice, tsla, 100e18, 0);
        vm.prank(owner);
        s.setStakeOpen(address(tsla), false);
        vm.expectRevert(UniStockStaking.Closed.selector);
        _stake(bob, tsla, 1e18, 0);
        vm.warp(block.timestamp + 30 * D);
        vm.prank(alice);
        s.withdraw(id, true);
        assertEq(tsla.balanceOf(alice), 1_000e18);
    }

    // ---------------------------------------------------------------- emergency exit

    function test_emergencyExitAfterSevenDaysPaused() public {
        uint256 id = _stake(alice, tsla, 100e18, 2); // a year's lock
        _fund(tsla, 365e6, 365 * D);
        vm.warp(block.timestamp + 10 * D);
        vm.expectRevert(UniStockStaking.NoEmergency.selector);
        vm.prank(alice);
        s.emergencyExit(id);

        vm.prank(guardian);
        s.pause();
        uint64 at = s.pausedAt();
        vm.warp(block.timestamp + 7 * D - 1);
        vm.expectRevert(UniStockStaking.NoEmergency.selector);
        vm.prank(alice);
        s.emergencyExit(id);
        // pausing again doesn't restart the clock
        vm.prank(guardian);
        s.pause();
        assertEq(s.pausedAt(), at);
        vm.warp(block.timestamp + 1);
        assertTrue(s.emergencyOpen());
        vm.expectRevert(UniStockStaking.NotYours.selector);
        vm.prank(bob);
        s.emergencyExit(id);

        uint256 earnedBefore = s.earned(id);
        assertGt(earnedBefore, 0);
        uint256 rescBefore = s.rescuable(address(usdc));
        vm.prank(alice);
        s.emergencyExit(id);
        assertEq(tsla.balanceOf(alice), 1_000e18, "principal back before the lock");
        assertEq(usdc.balanceOf(alice), 0, "rewards forfeited");
        assertEq(s.earned(id), 0);
        // forfeited rewards, and the rest of the stream (now with nobody staked), become rescuable
        assertApproxEqAbs(s.rescuable(address(usdc)), rescBefore + earnedBefore, 1);
        vm.warp(block.timestamp + 400 * D);
        _claim(alice, id); // nothing to pay, no revert
        vm.prank(owner);
        s.unpause();
        _stake(bob, tsla, 1e18, 0); // poke the pool so the idle stream is accounted
        assertLe(s.usdcOwed(), 1);
        assertApproxEqAbs(s.rescuable(address(usdc)), 365e6, 1);
    }

    function test_unpauseClosesEmergency() public {
        uint256 id = _stake(alice, tsla, 100e18, 2);
        vm.prank(guardian);
        s.pause();
        vm.warp(block.timestamp + 7 * D);
        vm.prank(owner);
        s.unpause();
        vm.expectRevert(UniStockStaking.NoEmergency.selector);
        vm.prank(alice);
        s.emergencyExit(id);
    }

    // ---------------------------------------------------------------- rescue limits

    function test_rescueCantTouchPrincipal() public {
        _stake(alice, tsla, 100e18, 0);
        _stake(bob, tsla, 50e18, 1);
        assertEq(s.rescuable(address(tsla)), 0);
        vm.expectRevert(UniStockStaking.OverOwed.selector);
        vm.prank(owner);
        s.rescue(address(tsla), owner, 1);
        tsla.mint(address(s), 7e18); // sent by mistake
        assertEq(s.rescuable(address(tsla)), 7e18);
        vm.expectRevert(UniStockStaking.OverOwed.selector);
        vm.prank(owner);
        s.rescue(address(tsla), owner, 7e18 + 1);
        vm.prank(owner);
        s.rescue(address(tsla), owner, 7e18);
        assertEq(tsla.balanceOf(address(s)), 150e18);
    }

    function test_rescueCantTouchPromisedUsdc() public {
        uint256 id = _stake(alice, tsla, 100e18, 0);
        _fund(tsla, 1_000e6, 10 * D);
        assertApproxEqAbs(s.rescuable(address(usdc)), 0, 1);
        usdc.mint(address(s), 5e6);
        uint256 r = s.rescuable(address(usdc));
        assertApproxEqAbs(r, 5e6, 1);
        vm.expectRevert(UniStockStaking.OverOwed.selector);
        vm.prank(owner);
        s.rescue(address(usdc), owner, r + 1);
        vm.prank(owner);
        s.rescue(address(usdc), owner, r);
        vm.warp(block.timestamp + 10 * D);
        _claim(alice, id); // the staker is still paid in full
        assertApproxEqAbs(usdc.balanceOf(alice), 1_000e6, 1);
    }

    function test_idleStreamBecomesRescuable() public {
        _fund(tsla, 100e6, 10 * D); // nobody staked
        vm.warp(block.timestamp + 5 * D);
        uint256 id = _stake(alice, tsla, 1e18, 0); // accrues: the first 5 days streamed to no one
        assertApproxEqAbs(s.rescuable(address(usdc)), 50e6, 1);
        vm.warp(block.timestamp + 5 * D);
        assertApproxEqAbs(s.earned(id), 50e6, 1);
    }

    function test_streamLeftAfterEveryoneExitsIsRescuable() public {
        uint256 id = _stake(alice, tsla, 100e18, 0);
        _fund(tsla, 600e6, 60 * D);
        vm.warp(block.timestamp + 30 * D);
        vm.prank(alice);
        s.withdraw(id, true); // nobody staked for the last 30 days, and nothing touches the pool again
        vm.warp(block.timestamp + 30 * D);
        assertLe(s.usdcOwed(), 1);
        uint256 r = s.rescuable(address(usdc));
        assertApproxEqAbs(r, 300e6, 2);
        vm.prank(owner);
        s.rescue(address(usdc), owner, r);
    }

    function test_strayTokenFullyRescuable() public {
        StakeTok stray = new StakeTok("X", 18);
        stray.mint(address(s), 9e18);
        assertEq(s.rescuable(address(stray)), 9e18);
        vm.prank(owner);
        s.rescue(address(stray), owner, 9e18);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        vm.prank(alice);
        s.rescue(address(stray), alice, 0);
    }

    function test_releaseSendsToStakerOnly() public {
        uint256 id = _stake(alice, tsla, 100e18, 2);
        _fund(tsla, 100e6, 10 * D);
        vm.warp(block.timestamp + 10 * D);
        vm.prank(owner);
        s.release(id);
        assertEq(tsla.balanceOf(alice), 1_000e18);
        assertEq(tsla.balanceOf(owner), 0);
        assertApproxEqAbs(s.earned(id), 100e6, 1); // rewards stay claimable
        _claim(alice, id);
        assertApproxEqAbs(usdc.balanceOf(alice), 100e6, 1);
    }

    function test_cantListUsdc() public {
        address[] memory ts = new address[](1);
        ts[0] = address(usdc);
        vm.expectRevert(UniStockStaking.BadToken.selector);
        vm.prank(owner);
        s.listTokens(ts);
    }

    // ---------------------------------------------------------------- token quirks

    function test_feeOnTransferStakesNet() public {
        FeeTok f = new FeeTok();
        address[] memory ts = new address[](1);
        ts[0] = address(f);
        vm.prank(owner);
        s.listTokens(ts);
        f.mint(alice, 100e18);
        vm.prank(alice);
        f.approve(address(s), type(uint256).max);
        uint256 id = _stake(alice, StakeTok(address(f)), 100e18, 0);
        (,,,,,, uint256 amt, uint256 w,,) = s.positions(id);
        assertEq(amt, 99e18);
        assertEq(w, 99e18);
        assertEq(s.rescuable(address(f)), 0);
        vm.warp(block.timestamp + 30 * D);
        vm.prank(alice);
        s.withdraw(id, true); // the contract never sends more than it holds
        assertEq(f.balanceOf(address(s)), 0);
    }

    function test_reentrancyBlocked() public {
        ReenterTok r = new ReenterTok();
        address[] memory ts = new address[](1);
        ts[0] = address(r);
        vm.prank(owner);
        s.listTokens(ts);
        r.mint(alice, 10e18);
        vm.prank(alice);
        r.approve(address(s), type(uint256).max);
        uint256 id = _stake(alice, StakeTok(address(r)), 10e18, 0);
        vm.warp(block.timestamp + 30 * D);
        r.arm(s, id);
        vm.expectRevert(); // ReentrancyGuardReentrantCall bubbles out of the token
        vm.prank(alice);
        s.withdraw(id, false);
    }

    // ---------------------------------------------------------------- solvency

    /// Random stakes, top-ups, claims and exits: the USDC held always covers what is owed, every staker can always
    /// take principal out, and at the end everything owed is paid with only dust left.
    function testFuzz_solvency(uint256 seed) public {
        uint256[] memory ids = new uint256[](24);
        uint256 n;
        for (uint256 step; step < 40; step++) {
            seed = uint256(keccak256(abi.encode(seed, step)));
            uint256 op = seed % 5;
            address u = (seed >> 8) % 2 == 0 ? alice : bob;
            StakeTok t = (seed >> 16) % 2 == 0 ? tsla : nvda;
            if (op == 0 && n < ids.length) {
                ids[n++] = _stake(u, t, 1e15 + ((seed >> 24) % 50e18), uint8((seed >> 40) % 3));
            } else if (op == 1) {
                _fund(t, 1 + (seed >> 24) % 5_000e6, 1 days + (seed >> 64) % (90 * D));
            } else if (op == 2 && n > 0) {
                uint256 id = ids[(seed >> 24) % n];
                (address o,,, bool open,,,,,,) = s.positions(id);
                _claim(o, id);
            } else if (op == 3 && n > 0) {
                uint256 id = ids[(seed >> 24) % n];
                (address o,,, bool open,, uint64 ua,,,,) = s.positions(id);
                if (open && block.timestamp >= ua) {
                    vm.prank(o);
                    s.withdraw(id, (seed >> 32) % 2 == 0);
                }
            }
            vm.warp(block.timestamp + (seed >> 128) % (20 * D));
            assertGe(usdc.balanceOf(address(s)), s.usdcOwed(), "insolvent");
        }
        // end: everyone exits after every lock and claims; the contract pays all of it
        vm.warp(block.timestamp + 800 * D);
        for (uint256 i; i < n; i++) {
            (address o,,, bool open,,,,,,) = s.positions(ids[i]);
            if (open) {
                vm.prank(o);
                s.withdraw(ids[i], true);
            } else {
                _claim(o, ids[i]);
            }
        }
        assertEq(tsla.balanceOf(address(s)), 0);
        assertEq(nvda.balanceOf(address(s)), 0);
        assertLe(s.usdcOwed(), 64, "only rounding dust stays reserved");
    }
}
