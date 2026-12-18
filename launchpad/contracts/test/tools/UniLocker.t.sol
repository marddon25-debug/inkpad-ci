// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {UniLocker} from "../../src/tools/UniLocker.sol";
import {UniAirdrop} from "../../src/tools/UniAirdrop.sol";
import {MockToken, FeeToken, ReentrantToken, MockPositionManager} from "./ToolsMocks.sol";

contract UniLockerTest is Test {
    UniLocker locker;
    MockToken token;
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address eve = makeAddr("eve");
    uint64 t0;

    function setUp() public {
        vm.warp(1_700_000_000);
        t0 = uint64(block.timestamp);
        locker = new UniLocker();
        token = new MockToken();
        token.mint(alice, 1_000 ether);
        vm.prank(alice);
        token.approve(address(locker), type(uint256).max);
    }

    function _lock(uint256 amt, address ben, uint64 start, uint64 end) internal returns (uint256) {
        vm.prank(alice);
        return locker.lockToken(address(token), amt, ben, start, end);
    }

    // ------------------------------------------------------------ token locks

    function test_lockToken_recordsEverything() public {
        vm.expectEmit(true, true, true, true);
        emit UniLocker.LockCreated(0, 0, address(token), bob, alice, 100 ether, 0, t0, t0 + 100);
        uint256 id = _lock(100 ether, bob, t0, t0 + 100);
        assertEq(id, 0);
        assertEq(locker.lockCount(), 1);
        UniLocker.LockInfo memory i = locker.lockInfo(id);
        assertEq(i.kind, 0);
        assertEq(i.asset, address(token));
        assertEq(i.beneficiary, bob);
        assertEq(i.creator, alice);
        assertEq(i.amount, 100 ether);
        assertEq(i.withdrawn, 0);
        assertEq(i.start, t0);
        assertEq(i.end, t0 + 100);
        assertEq(i.claimableNow, 0);
        assertEq(token.balanceOf(address(locker)), 100 ether);
    }

    function test_linearVesting_math() public {
        uint256 id = _lock(100 ether, bob, t0 + 100, t0 + 500);
        vm.warp(t0 + 50);
        assertEq(locker.claimable(id), 0);
        vm.warp(t0 + 200); // 100/400 = 25%
        assertEq(locker.claimable(id), 25 ether);
        vm.prank(bob);
        assertEq(locker.withdraw(id), 25 ether);
        assertEq(token.balanceOf(bob), 25 ether);
        assertEq(locker.claimable(id), 0);
        vm.prank(bob);
        vm.expectRevert(UniLocker.NothingToWithdraw.selector);
        locker.withdraw(id);
        vm.warp(t0 + 400); // 75%
        assertEq(locker.claimable(id), 50 ether);
        vm.warp(t0 + 10_000);
        assertEq(locker.claimable(id), 75 ether);
        vm.prank(bob);
        locker.withdraw(id);
        assertEq(token.balanceOf(bob), 100 ether);
        assertEq(locker.lockInfo(id).withdrawn, 100 ether);
        assertEq(token.balanceOf(address(locker)), 0);
    }

    function testFuzz_vestingNeverOverpays(uint64 dt, uint64 dur, uint96 amt) public {
        vm.assume(amt > 0 && dur > 0 && dur < 10 * 365 days);
        token.mint(alice, amt);
        uint256 id = _lock(amt, bob, t0, t0 + dur);
        vm.warp(t0 + (dt % (uint64(dur) * 2)));
        uint256 c = locker.claimable(id);
        assertLe(c, amt);
        if (block.timestamp >= t0 + dur) assertEq(c, amt);
    }

    function test_cliff_releasesAllAtEnd() public {
        uint256 id = _lock(100 ether, bob, t0 + 100, t0 + 100);
        vm.warp(t0 + 99);
        assertEq(locker.claimable(id), 0);
        vm.prank(bob);
        vm.expectRevert(UniLocker.NothingToWithdraw.selector);
        locker.withdraw(id);
        vm.warp(t0 + 100);
        assertEq(locker.claimable(id), 100 ether);
        vm.prank(bob);
        locker.withdraw(id);
        assertEq(token.balanceOf(bob), 100 ether);
    }

    function test_lockToken_validation() public {
        vm.startPrank(alice);
        vm.expectRevert(UniLocker.ZeroAmount.selector);
        locker.lockToken(address(token), 0, bob, t0, t0 + 1);
        vm.expectRevert(UniLocker.BadSchedule.selector);
        locker.lockToken(address(token), 1, bob, t0, t0); // end not in future
        vm.expectRevert(UniLocker.BadSchedule.selector);
        locker.lockToken(address(token), 1, bob, t0 + 10, t0 + 5); // start > end
        vm.expectRevert(UniLocker.ZeroAddress.selector);
        locker.lockToken(address(token), 1, address(0), t0, t0 + 5);
        vm.expectRevert(UniLocker.ZeroAddress.selector);
        locker.lockToken(address(0), 1, bob, t0, t0 + 5);
        vm.stopPrank();
    }

    function test_feeOnTransfer_recordsReceived() public {
        FeeToken ft = new FeeToken();
        ft.mint(alice, 100 ether);
        vm.startPrank(alice);
        ft.approve(address(locker), type(uint256).max);
        uint256 id = locker.lockToken(address(ft), 100 ether, bob, t0, t0 + 10);
        vm.stopPrank();
        assertEq(locker.lockInfo(id).amount, 90 ether);
        vm.warp(t0 + 10);
        vm.prank(bob);
        locker.withdraw(id);
        assertEq(ft.balanceOf(bob), 81 ether);
        assertEq(ft.balanceOf(address(locker)), 0);
    }

    function test_twoLocksSameToken_isolated() public {
        uint256 a = _lock(10 ether, bob, t0, t0 + 10);
        uint256 b = _lock(20 ether, eve, t0, t0 + 20);
        vm.warp(t0 + 100);
        vm.prank(bob);
        locker.withdraw(a);
        vm.prank(eve);
        locker.withdraw(b);
        assertEq(token.balanceOf(bob), 10 ether);
        assertEq(token.balanceOf(eve), 20 ether);
    }

    // ------------------------------------------------------------ access control

    function test_accessControl_everyMutator() public {
        uint256 id = _lock(100 ether, bob, t0, t0 + 100);
        vm.warp(t0 + 200);
        vm.startPrank(eve);
        vm.expectRevert(UniLocker.NotBeneficiary.selector);
        locker.withdraw(id);
        vm.expectRevert(UniLocker.NotBeneficiary.selector);
        locker.extend(id, t0 + 1000);
        vm.expectRevert(UniLocker.NotBeneficiary.selector);
        locker.transferLock(id, eve);
        vm.expectRevert(UniLocker.NotBeneficiary.selector);
        locker.collectFees(id);
        vm.stopPrank();
        // the creator is not the beneficiary either
        vm.prank(alice);
        vm.expectRevert(UniLocker.NotBeneficiary.selector);
        locker.withdraw(id);
        vm.expectRevert(UniLocker.UnknownLock.selector);
        locker.withdraw(99);
        vm.expectRevert(UniLocker.UnknownLock.selector);
        locker.lockInfo(99);
    }

    function test_extend_onlyLater() public {
        uint256 id = _lock(100 ether, bob, t0, t0 + 100);
        vm.startPrank(bob);
        vm.expectRevert(UniLocker.NotLater.selector);
        locker.extend(id, t0 + 100);
        vm.expectRevert(UniLocker.NotLater.selector);
        locker.extend(id, t0 + 50);
        vm.expectEmit(true, false, false, true);
        emit UniLocker.Extended(id, t0 + 100, t0 + 200);
        locker.extend(id, t0 + 200);
        vm.stopPrank();
        assertEq(locker.lockInfo(id).end, t0 + 200);
        vm.warp(t0 + 100);
        assertEq(locker.claimable(id), 50 ether);
    }

    function test_transferLock() public {
        uint256 id = _lock(100 ether, bob, t0, t0 + 100);
        vm.prank(bob);
        vm.expectRevert(UniLocker.ZeroAddress.selector);
        locker.transferLock(id, address(0));
        vm.prank(bob);
        locker.transferLock(id, eve);
        assertEq(locker.lockInfo(id).beneficiary, eve);
        vm.warp(t0 + 100);
        vm.prank(bob);
        vm.expectRevert(UniLocker.NotBeneficiary.selector);
        locker.withdraw(id);
        vm.prank(eve);
        locker.withdraw(id);
        assertEq(token.balanceOf(eve), 100 ether);
        assertEq(locker.locksOf(eve, 0, 10)[0], id);
    }

    function test_paging() public {
        for (uint256 i; i < 5; ++i) _lock(1 ether, bob, t0, t0 + 10);
        uint256[] memory p = locker.locksOf(bob, 1, 2);
        assertEq(p.length, 2);
        assertEq(p[0], 1);
        assertEq(p[1], 2);
        assertEq(locker.locksOf(bob, 3, 100).length, 2);
        assertEq(locker.locksOf(bob, 5, 1).length, 0);
        assertEq(locker.locksOf(alice, 0, 100).length, 5); // creator indexed too
        assertEq(locker.locksOfAsset(address(token), 0, 3).length, 3);
        assertEq(locker.locksOfAssetCount(address(token)), 5);
        assertEq(locker.locksOfCount(bob), 5);
        // a self-lock is indexed once
        _lock(1 ether, alice, t0, t0 + 10);
        assertEq(locker.locksOfCount(alice), 6);
    }

    // ------------------------------------------------------------ NFT locks

    function _nftLock(MockPositionManager pm, uint64 end) internal returns (uint256 id) {
        pm.mint(alice, 7);
        vm.startPrank(alice);
        pm.approve(address(locker), 7);
        id = locker.lockNft(address(pm), 7, bob, end);
        vm.stopPrank();
    }

    function test_nftLock_collectFees_withdraw() public {
        MockPositionManager pm = new MockPositionManager();
        uint256 id = _nftLock(pm, t0 + 100);
        assertEq(pm.ownerOf(7), address(locker));
        UniLocker.LockInfo memory i = locker.lockInfo(id);
        assertEq(i.kind, 1);
        assertEq(i.tokenId, 7);
        assertEq(i.amount, 1);

        vm.prank(eve);
        vm.expectRevert(UniLocker.NotBeneficiary.selector);
        locker.collectFees(id);

        vm.prank(bob);
        (uint256 a0, uint256 a1) = locker.collectFees(id);
        assertEq(a0, 5 ether);
        assertEq(a1, 7 ether);
        assertEq(pm.token0().balanceOf(bob), 5 ether);
        assertEq(pm.token1().balanceOf(bob), 7 ether);
        assertEq(pm.lastRecipient(), bob);
        assertEq(pm.lastTokenId(), 7);
        assertEq(pm.lastMax0(), type(uint128).max);
        assertEq(pm.lastMax1(), type(uint128).max);
        assertEq(pm.ownerOf(7), address(locker)); // still locked

        vm.prank(bob);
        vm.expectRevert(UniLocker.StillLocked.selector);
        locker.withdraw(id);

        vm.warp(t0 + 100);
        assertEq(locker.claimable(id), 1);
        vm.prank(bob);
        locker.withdraw(id);
        assertEq(pm.ownerOf(7), bob);
        vm.startPrank(bob);
        vm.expectRevert(UniLocker.NothingToWithdraw.selector);
        locker.withdraw(id);
        vm.expectRevert(UniLocker.NothingToWithdraw.selector);
        locker.collectFees(id);
        vm.expectRevert(UniLocker.NothingToWithdraw.selector);
        locker.extend(id, t0 + 1000);
        vm.stopPrank();
    }

    function test_nft_extend_and_transfer() public {
        MockPositionManager pm = new MockPositionManager();
        uint256 id = _nftLock(pm, t0 + 100);
        vm.prank(bob);
        locker.extend(id, t0 + 300);
        vm.prank(bob);
        locker.transferLock(id, eve);
        vm.warp(t0 + 200);
        vm.prank(eve);
        vm.expectRevert(UniLocker.StillLocked.selector);
        locker.withdraw(id);
        vm.prank(eve);
        locker.collectFees(id);
        assertEq(pm.token0().balanceOf(eve), 5 ether);
    }

    function test_collectFees_onTokenLock_reverts() public {
        uint256 id = _lock(1 ether, bob, t0, t0 + 10);
        vm.prank(bob);
        vm.expectRevert(UniLocker.NotNftLock.selector);
        locker.collectFees(id);
    }

    function test_unsolicitedNft_refused() public {
        MockPositionManager pm = new MockPositionManager();
        pm.mint(alice, 1);
        vm.prank(alice);
        vm.expectRevert(UniLocker.UnexpectedNft.selector);
        pm.safeTransferFrom(alice, address(locker), 1);
        // a direct call pretending to be the hook is refused too
        vm.expectRevert(UniLocker.UnexpectedNft.selector);
        locker.onERC721Received(address(locker), alice, 1, "");
    }

    function test_lockNft_validation() public {
        MockPositionManager pm = new MockPositionManager();
        pm.mint(alice, 7);
        vm.startPrank(alice);
        pm.approve(address(locker), 7);
        vm.expectRevert(UniLocker.BadSchedule.selector);
        locker.lockNft(address(pm), 7, bob, t0);
        vm.expectRevert(UniLocker.ZeroAddress.selector);
        locker.lockNft(address(pm), 7, address(0), t0 + 1);
        vm.stopPrank();
        // someone else's NFT cannot be locked
        vm.prank(eve);
        vm.expectRevert();
        locker.lockNft(address(pm), 7, eve, t0 + 1);
    }

    // ------------------------------------------------------------ reentrancy

    function test_reentrancy_withdraw_blocked() public {
        ReentrantToken rt = new ReentrantToken();
        rt.mint(alice, 100 ether);
        vm.startPrank(alice);
        rt.approve(address(locker), type(uint256).max);
        // beneficiary is the token itself so a re-entered withdraw would pass the beneficiary check
        uint256 id = locker.lockToken(address(rt), 100 ether, address(rt), t0, t0 + 100);
        vm.stopPrank();
        rt.arm(address(locker), address(locker), abi.encodeCall(UniLocker.withdraw, (id)));
        vm.warp(t0 + 50);
        vm.prank(address(rt));
        vm.expectRevert(ReentrancyGuard.ReentrancyGuardReentrantCall.selector);
        locker.withdraw(id);
        assertEq(locker.lockInfo(id).withdrawn, 0);
    }

    // ------------------------------------------------------------ ownerless

    function test_noOwnerSurface() public view {
        // The ABI has no owner()/pause()/fee functions: a call to owner() must fail.
        (bool ok,) = address(locker).staticcall(abi.encodeWithSignature("owner()"));
        assertFalse(ok);
    }
}

/// Deploys both tools through the Arachnid CREATE2 deployer (etched locally) and measures the gas.
contract UniToolsCreate2Test is Test {
    address constant DEPLOYER = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    bytes constant DEPLOYER_CODE =
        hex"7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe03601600081602082378035828234f58015156039578182fd5b8082525050506014600cf3";
    bytes32 constant SALT = keccak256("unipad.tools.v1");

    function _deploy(bytes memory initcode) internal returns (address a, uint256 gasUsed) {
        uint256 g = gasleft();
        (bool ok, bytes memory ret) = DEPLOYER.call(abi.encodePacked(SALT, initcode));
        gasUsed = g - gasleft();
        assertTrue(ok);
        a = address(bytes20(ret));
    }

    function test_create2_deterministic() public {
        vm.etch(DEPLOYER, DEPLOYER_CODE);
        bytes memory li = type(UniLocker).creationCode;
        bytes memory ai = type(UniAirdrop).creationCode;
        (address l, uint256 gl) = _deploy(li);
        (address a, uint256 ga) = _deploy(ai);
        assertEq(l, vm.computeCreate2Address(SALT, keccak256(li), DEPLOYER));
        assertEq(a, vm.computeCreate2Address(SALT, keccak256(ai), DEPLOYER));
        assertGt(l.code.length, 0);
        assertGt(a.code.length, 0);
        emit log_named_address("UniLocker", l);
        emit log_named_uint("UniLocker deploy gas (exec, excl. 21k + calldata)", gl);
        emit log_named_uint("UniLocker initcode bytes", li.length);
        emit log_named_address("UniAirdrop", a);
        emit log_named_uint("UniAirdrop deploy gas (exec, excl. 21k + calldata)", ga);
        emit log_named_uint("UniAirdrop initcode bytes", ai.length);
        // the deployed contracts work without any setup
        assertEq(UniLocker(l).lockCount(), 0);
        assertEq(UniAirdrop(a).poolCount(), 0);
        // a second deployment of the same initcode fails (address already taken)
        (bool ok,) = DEPLOYER.call(abi.encodePacked(SALT, li));
        assertFalse(ok);
    }
}
